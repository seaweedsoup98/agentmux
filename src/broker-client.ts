import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { access, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import lockfile from 'proper-lockfile';
import {
  BROKER_PROTOCOL,
  agentmuxVersion,
  brokerEndpoint,
  brokerTokenPath,
  compareVersions,
  ensureBrokerToken,
  type BrokerRequest,
  type BrokerResponse,
} from './broker-protocol.js';
import { withoutHostSession } from './broker-env.js';
import { brokerLogPath, logTail, openLogForChild, writeLog } from './broker-log.js';
import { JobRuntime } from './runtime.js';
import { StateStore } from './state.js';
import { isPendingJob } from './types.js';
import type {
  ExecutionController,
  ExecutionOwner,
  ExecutionRequest,
  ExecutionStatus,
  ProviderName,
} from './types.js';
import type { ProviderHealthOptions } from './provider-health.js';
import { agentmuxCommand } from './install/launch.js';

const CONNECT_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 8_000;
/** How long a request rejected by a stopping broker is retried against its successor. */
const STOPPING_RETRY_MS = 15_000;
const STOPPING_POLL_MS = 200;
const STOPPING = /^Broker is stopping/;
type BrokerPayload = BrokerRequest extends infer T ? T extends {id:string;token:string} ? Omit<T,'id'|'token'> : never : never;
interface Target { statePath: string; endpoint: string; token: string }

/** The broker cannot be used; nothing was started. The message says why and where the log is. */
export class BrokerUnavailableError extends Error {}
/** `stopBroker` found the broker busy and left it running; the message lists its pending work. */
export class BrokerBusyError extends Error {}
class BrokerNotRunning extends Error {}

export class BrokerExecutionController implements ExecutionController {
  private target?: Target;
  private currentOwner?: ExecutionOwner;
  private preparing?: Promise<ExecutionOwner>;
  private probes?: JobRuntime;

  private constructor(private readonly requestedPath: string, target?: Target, owner?: ExecutionOwner) {
    this.target = target;
    this.currentOwner = owner;
  }

  /** The broker this host last used; none before the first job. */
  get owner(): ExecutionOwner | undefined { return this.currentOwner; }

  /** A controller that does nothing until the first job: then it uses or starts the broker. */
  static lazy(statePath: string): BrokerExecutionController {
    return new BrokerExecutionController(statePath);
  }

  /** Use or start the broker now. */
  static async create(statePath: string): Promise<BrokerExecutionController> {
    const controller = new BrokerExecutionController(statePath);
    await controller.prepare();
    return controller;
  }

  static fromExisting(statePath:string,endpoint:string,token:string,owner:ExecutionOwner):BrokerExecutionController {
    return new BrokerExecutionController(statePath,{statePath,endpoint,token},owner);
  }

  /** Use the running broker or start one, before a job is recorded. */
  prepare(): Promise<ExecutionOwner> {
    this.preparing ??= (async () => {
      try {
        const target = await this.resolve();
        this.currentOwner = await ensureBroker(target.statePath, target.endpoint, target.token);
        return this.currentOwner;
      } catch (error) {
        throw unavailable(error);
      } finally {
        this.preparing = undefined;
      }
    })();
    return this.preparing;
  }

  async submit(request: ExecutionRequest): Promise<void> {
    await this.call({ type: 'run', request }, true);
  }

  async signalDelivery(): Promise<void> {
    // Best effort. The message stays durable even on older brokers.
    await this.call({ type: 'mail-ready' }, false);
  }

  async steer(messageId: string): Promise<import('./types.js').SteerResult> {
    try {
      // No reconnect/replay: the first broker may already have injected the message.
      return (await this.call({ type: 'steer', messageId }, false)).steering ?? 'unknown';
    } catch (error) {
      if (notRunning(error) || (error instanceof BrokerRejected && /^Unsupported broker request/.test(error.message))) return 'unavailable';
      return 'unknown';
    }
  }

  /** Nothing to cancel when no broker runs: a job without a live owner is reconciled from the state. */
  async cancel(jobId: string, waitMs?: number): Promise<void> {
    await this.call({ type: 'cancel', jobId, ...(waitMs ? { waitMs } : {}) }, false).catch(nothingToStop);
  }

  async closeAgents(agentIds: string[], waitMs?: number): Promise<void> {
    if (!agentIds.length) return;
    await this.call({ type: 'close-agents', agentIds, ...(waitMs ? { waitMs } : {}) }, false).catch((error) => {
      // A broker before 0.7 does not know the request; its scheduler closes stopped workers on its own.
      if (error instanceof BrokerRejected && /^Unsupported broker request/.test(error.message)) return;
      nothingToStop(error);
    });
  }

  async status(): Promise<ExecutionStatus> {
    const response = await this.call({ type: 'status' }, false).catch((error) => {
      if (notRunning(error)) return undefined;
      throw error;
    });
    return {
      mode: 'broker',
      owner: response?.owner,
      activeJobs: response?.activeJobs ?? 0,
      ...(response?.openWorkers !== undefined ? { openWorkers: response.openWorkers } : {}),
      ...(this.target ? { endpoint: this.target.endpoint } : {}),
    };
  }

  /** The running broker's view (its environment is the workers'); without one, this process probes. */
  async providers(options:ProviderHealthOptions={}) {
    const r=await this.call({type:'providers',options},false).catch(error=>{if(notRunning(error))return undefined;throw error;});
    if(!r)return this.localProbes().providers(options);
    if(!r.providers)throw new Error('Broker did not return provider health');
    return r.providers;
  }

  async models(provider:ProviderName,query?:string) {
    const r=await this.call({type:'models',provider,query},false).catch(error=>{if(notRunning(error))return undefined;throw error;});
    if(!r)return this.localProbes().models(provider,query);
    if(!r.models)throw new Error('Broker did not return a model catalog');
    return r.models;
  }

  async shutdown(): Promise<void> {
    // The broker intentionally outlives the MCP stdio client.
  }

  private localProbes(): JobRuntime {
    return this.probes ??= new JobRuntime(new StateStore(this.requestedPath), { mode: 'local', persistent: false, pid: process.pid, instanceId: 'probe' });
  }

  /** Endpoint and token, creating the token: only for starting a broker. */
  private async resolve(): Promise<Target> {
    if (!this.target) {
      const token = await ensureBrokerToken(brokerTokenPath(this.requestedPath));
      const statePath = await canonicalBrokerStatePath(this.requestedPath);
      this.target = { statePath, endpoint: brokerEndpoint(statePath), token };
    }
    return this.target;
  }

  /** Endpoint and token of a broker that may be running, without creating anything. */
  private async running(): Promise<Target | undefined> {
    if (this.target) return this.target;
    let token: string;
    try { token = (await readFile(brokerTokenPath(this.requestedPath), 'utf8')).trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    const statePath = await canonicalBrokerStatePath(this.requestedPath);
    this.target = { statePath, endpoint: brokerEndpoint(statePath), token };
    return this.target;
  }

  /** With start, a broker that cannot be reached is started (or found) once; otherwise none is started. */
  private async call(payload:BrokerPayload,start:boolean):Promise<BrokerResponse> {
    const target=start?await this.resolve():await this.running();
    if(!target)throw new BrokerNotRunning('No broker is running');
    let response:BrokerResponse;
    const deadline=Date.now()+STOPPING_RETRY_MS;
    let reconnected=false;
    while(true){
      try {
        response=await requestBroker(target.endpoint,target.token,payload);
        break;
      } catch(error) {
        if(!start)throw error;
        // A broker that is shutting down for idleness rejects new work: once it is gone a new
        // broker starts and takes the request. Otherwise a job stored just before the shutdown
        // would stay queued until some later call happened to start a broker.
        if(error instanceof BrokerRejected&&STOPPING.test(error.message)&&Date.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,STOPPING_POLL_MS));
          this.currentOwner=await ensureBroker(target.statePath,target.endpoint,target.token).catch(()=>this.currentOwner);
          continue;
        }
        // Application-level rejection is not a disconnected broker.
        if(error instanceof BrokerRejected)throw error;
        // A broker that cannot be reached is started (or found) once; a second failure is real.
        if(reconnected)throw error;
        reconnected=true;
        try{this.currentOwner=await ensureBroker(target.statePath,target.endpoint,target.token);}
        catch(failure){throw unavailable(failure);}
      }
    }
    if(response.owner)this.currentOwner=response.owner;
    return response;
  }
}

/** A stop request needs no broker that is not running or is stopping: its jobs are reconciled from the state. */
function nothingToStop(error: unknown): void {
  if (notRunning(error) || (error instanceof BrokerRejected && STOPPING.test(error.message))) return;
  throw error;
}

function notRunning(error: unknown): boolean {
  if (error instanceof BrokerNotRunning) return true;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

function unavailable(error: unknown): BrokerUnavailableError {
  if (error instanceof BrokerUnavailableError) return error;
  const cause = (error instanceof Error ? error.message : String(error)).replace(/\.?\s*$/, '.');
  return new BrokerUnavailableError('AgentMux could not use its broker, so nothing was started: ' + cause + ' Broker log: ' + brokerLogPath());
}

/** The broker to use: a running one of this version or newer (same protocol) as it is, whatever its
 * install path. An older one is replaced when idle and kept, with an error, when busy. One that
 * cannot be used is never stopped or started over. */
async function ensureBroker(
  statePath: string,
  endpoint: string,
  token: string,
): Promise<ExecutionOwner> {
  const existing = await hello(endpoint, token).catch(() => undefined);
  if (existing?.owner && usable(existing)) return existing.owner;

  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  // The same lock as AgentMux 0.6, so hosts of either version start one broker at a time.
  const release = await lockfile.lock(statePath, {
    realpath: false,
    lockfilePath: statePath + '.broker-start.lock',
    stale: 15_000,
    retries: {
      retries: 50,
      factor: 1.2,
      minTimeout: 25,
      maxTimeout: 200,
      randomize: true,
    },
  });

  try {
    const second = await hello(endpoint, token).catch(() => undefined);
    if (second?.owner) {
      if (usable(second)) return second.owner;
      await retireOlder(statePath, endpoint, token, second);
    }
    return await startBroker(statePath, endpoint, token);
  } finally {
    await release();
  }
}

function usable(response: BrokerResponse): boolean {
  return response.protocol === BROKER_PROTOCOL && compareVersions(response.version, agentmuxVersion()) >= 0;
}

/** Stop an older idle broker so this version's can start. A busy one keeps running and the error lists
 * its work; a newer one that speaks another protocol is not touched. */
async function retireOlder(statePath: string, endpoint: string, token: string, response: BrokerResponse): Promise<void> {
  if (compareVersions(response.version, agentmuxVersion()) >= 0) {
    throw new BrokerUnavailableError('The running broker is ' + who(response) + ', newer than this AgentMux ' + agentmuxVersion() +
      ', and speaks broker protocol ' + (response.protocol ?? 'unknown') + ' (this host: ' + BROKER_PROTOCOL + '). It was left running and nothing was started. ' +
      'Run "' + agentmuxCommand('setup') + '" from the newer version, then fully quit and reopen this host. Broker log: ' + brokerLogPath());
  }
  const reply = await requestBroker(endpoint, token, { type: 'stop-idle' }).catch(() => undefined);
  if (reply?.stopped || !(await hello(endpoint, token).catch(() => undefined))?.owner) {
    writeLog(brokerLogPath(), 'host pid ' + process.pid + ' (AgentMux ' + agentmuxVersion() + ') stopped the idle older broker ' + who(response));
    await untilGone(endpoint, token, response);
    return;
  }
  const work = await pendingWork(statePath, response.owner?.instanceId);
  throw new BrokerUnavailableError(
    'An older AgentMux broker (' + who(response) + ') is ' + (work.length ? 'finishing ' + count(work.length, 'job') : 'busy') +
    ', so this AgentMux ' + agentmuxVersion() + ' host started nothing and left it running.' +
    (work.length ? '\n' + work.join('\n') + '\n' : ' ') +
    'Retry after that work ends' + (work.length ? ', or stop it with ' + agentmuxCommand('cancel <job id>') : '') +
    '. Broker log: ' + brokerLogPath());
}

async function untilGone(endpoint: string, token: string, response?: BrokerResponse): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await hello(endpoint, token).catch(() => undefined))?.owner) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('The broker' + (response ? ' ' + who(response) : '') + ' did not exit after an idle stop.');
}

async function startBroker(statePath: string, endpoint: string, token: string): Promise<ExecutionOwner> {
  const launch = await brokerLaunchSpec();
  const logPath = brokerLogPath();
  writeLog(logPath, 'host pid ' + process.pid + ' (AgentMux ' + agentmuxVersion() + ') starts a broker for ' + statePath);
  const log = openLogForChild(logPath);
  let exited: string | undefined;
  try {
    const child = spawn(process.execPath, [...launch.nodeArgs, launch.script], {
      detached: true,
      stdio: log ? ['ignore', log.fd, log.fd] : 'ignore',
      windowsHide: true,
      env: brokerEnvironment(process.env, { statePath, endpoint, token }),
    });
    child.once('error', (error) => { exited = error.message; });
    child.once('exit', (code, signal) => { exited = signal ? 'signal ' + signal : 'exit code ' + code; });
    child.unref();
  } finally {
    if (log) closeSync(log.fd);
  }

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const response = await hello(endpoint, token).catch(() => undefined);
    if (response?.owner) return response.owner;
    if (exited) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const tail = log ? logTail(logPath, log.offset) : '';
  throw new Error((exited ? 'the broker process ended (' + exited + ') before it answered' : 'the broker did not answer within ' + START_TIMEOUT_MS / 1000 + ' seconds') +
    (tail ? '; its log ends with: ' + tail : ''));
}

/** The broker's environment: the user's, without what only means something inside the host session
 * that happened to start it, plus its own state path and credentials. */
export function brokerEnvironment(env: NodeJS.ProcessEnv, broker: { statePath: string; endpoint: string; token: string }): NodeJS.ProcessEnv {
  return {
    ...withoutHostSession(env),
    AGENTMUX_STATE_PATH: broker.statePath,
    AGENTMUX_BROKER_ENDPOINT: broker.endpoint,
    AGENTMUX_BROKER_TOKEN: broker.token,
  };
}

function compatibleOwner(response: BrokerResponse): ExecutionOwner {
  if (!response.owner || response.protocol !== BROKER_PROTOCOL) throw new Error(mismatchMessage(response));
  return response.owner;
}

/** Who the running broker is, for messages: AgentMux 0.2 brokers report only their protocol. */
export function describeBroker(response: BrokerResponse): string {
  return who(response) + (response.entry ? ' (' + response.entry + ')' : '');
}

function who(response: BrokerResponse): string {
  const version = response.version ? 'AgentMux ' + response.version : 'an AgentMux broker with protocol ' + (response.protocol ?? 'unknown');
  return version + (response.owner?.pid ? ', pid ' + response.owner.pid : '');
}

function mismatchMessage(response: BrokerResponse): string {
  return 'The running broker is ' + describeBroker(response) + ', but this is AgentMux ' + agentmuxVersion() +
    '. Hosts still registered to the old version start the old broker again: run "' + agentmuxCommand('setup') + '" from AgentMux ' +
    agentmuxVersion() + ', restart Claude Code, Codex and Antigravity, then retry.';
}

function count(n: number, noun: string): string { return n + ' ' + noun + (n === 1 ? '' : 's'); }

/** One line per pending broker job (of one broker instance when given; queued jobs belong to any): id,
 * status, worker and the host or worker it reports to. */
export async function pendingWork(statePath: string, instanceId?: string): Promise<string[]> {
  const state = await new StateStore(statePath).load().catch(() => undefined);
  if (!state) return [];
  return Object.values(state.jobs)
    .filter((job) => isPendingJob(job) && job.ownerMode === 'broker' && (job.status === 'queued' || !instanceId || job.ownerInstanceId === instanceId))
    .map((job) => {
      const agent = state.agents[job.agentId];
      const worker = (agent?.provider ?? 'unknown') + ' worker ' + job.agentId + (agent?.name ? ' "' + agent.name + '"' : '');
      const to = job.replyToId ?? agent?.supervisorSessionId ?? agent?.parentAgentId;
      const host = to ? state.hostSessions?.[to] : undefined;
      const owner = !to ? 'started outside an MCP host'
        : host ? 'for host ' + (host.name ? '"' + host.name + '" (' + host.id + ')' : host.id) + (host.client ? ', ' + host.client : '')
        : 'for worker ' + to;
      return '  ' + job.id + '  ' + job.status + '  ' + worker + '  ' + owner;
    });
}

async function brokerLaunchSpec(): Promise<{
  script: string;
  nodeArgs: string[];
}> {
  const js = fileURLToPath(new URL('./broker.js', import.meta.url));
  try {
    await access(js);
    return { script: js, nodeArgs: [] };
  } catch {
    return {
      script: fileURLToPath(new URL('./broker.ts', import.meta.url)),
      nodeArgs: ['--import', 'tsx'],
    };
  }
}

async function hello(endpoint: string, token: string): Promise<BrokerResponse> {
  return requestBroker(endpoint, token, { type: 'hello' });
}

/** How long a request may take. A cancel or close that waits for processes to end gets its wait and a margin. */
function requestTimeoutMs(payload: BrokerPayload): number {
  if (payload.type === 'providers') return 45_000;
  if (payload.type === 'models') return 20_000;
  if ((payload.type === 'cancel' || payload.type === 'close-agents') && payload.waitMs) return payload.waitMs + 5_000;
  return CONNECT_TIMEOUT_MS;
}

function requestBroker(
  endpoint: string,
  token: string,
  payload: BrokerPayload,
): Promise<BrokerResponse> {
  const id = 'r_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const request = { id, token, ...payload } as BrokerRequest;

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = '';
    let settled = false;

    const finish = (error?: Error, response?: BrokerResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else if (!response) reject(new Error('Broker returned no response'));
      else if (!response.ok) reject(new BrokerRejected(response.error ?? 'Broker request failed'));
      else resolve(response);
    };

    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(JSON.stringify(request) + '\n');
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) {
        finish(new Error('Broker response exceeded 1 MiB'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as BrokerResponse;
        if (response.id !== id) {
          finish(new Error('Broker response ID mismatch'));
          return;
        }
        finish(undefined, response);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('error', (error) => finish(error));
    socket.once('end',()=>finish(new Error('AgentMux broker closed without a response')));
    const timer = setTimeout(
      () => finish(new Error('Timed out communicating with agentmux broker')),
      requestTimeoutMs(payload),
    );
    timer.unref();
  });
}


class BrokerRejected extends Error {}

async function canonicalBrokerStatePath(statePath: string): Promise<string> {
  if (process.platform !== 'win32') return statePath;
  // The token already exists, even when the state file has not been created yet.
  // Resolve its on-disk spelling so case variants share one pipe and startup lock.
  const tokenPath = brokerTokenPath(statePath);
  const suffixLength = tokenPath.length - statePath.length;
  return (await realpath(tokenPath)).slice(0, -suffixLength);
}

/** Inspect an existing broker without starting a process or creating a token. */
export async function existingBroker(statePath:string):Promise<BrokerExecutionController|undefined>{
  let token:string;
  try{token=(await readFile(brokerTokenPath(statePath),'utf8')).trim();}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  const canonicalPath=await canonicalBrokerStatePath(statePath);
  const endpoint=brokerEndpoint(canonicalPath);
  let response:BrokerResponse;
  try{response=await hello(endpoint,token);}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='ENOENT'||code==='ECONNREFUSED')return undefined;
    throw error;
  }
  return BrokerExecutionController.fromExisting(canonicalPath,endpoint,token,compatibleOwner(response));
}

/** Who answers on a state's broker endpoint, without starting anything: 'none' when nothing listens
 * there (or no broker was ever started for it), undefined when that cannot be told. */
export async function brokerOwnerAt(statePath: string): Promise<ExecutionOwner | 'none' | undefined> {
  let token: string;
  try { token = (await readFile(brokerTokenPath(statePath), 'utf8')).trim(); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : undefined; }
  try {
    const response = await hello(brokerEndpoint(await canonicalBrokerStatePath(statePath)), token);
    return response.owner;
  } catch (error) {
    return notRunning(error) ? 'none' : undefined;
  }
}

export type BrokerInfo =
  | { running: false }
  | { running: true; version?: string; protocol?: number; entry?: string; owner?: ExecutionOwner; activeJobs?: number; openWorkers?: number }
  | { running: 'unknown'; error: string };

/** The running broker, for `status` and setup: version, pid, who started it and its work. Starts
 * nothing and creates no token; an older protocol is described from its greeting alone. */
export async function brokerInfo(statePath: string): Promise<BrokerInfo> {
  let token: string;
  try { token = (await readFile(brokerTokenPath(statePath), 'utf8')).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { running: false };
    return { running: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  let endpoint: string;
  let greeting: BrokerResponse;
  try {
    endpoint = brokerEndpoint(await canonicalBrokerStatePath(statePath));
    greeting = await hello(endpoint, token);
  } catch (error) {
    if (notRunning(error)) return { running: false };
    return { running: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  const status = greeting.protocol === BROKER_PROTOCOL ? await requestBroker(endpoint, token, { type: 'status' }).catch(() => undefined) : undefined;
  return {
    running: true,
    ...(greeting.version ? { version: greeting.version } : {}),
    ...(greeting.protocol !== undefined ? { protocol: greeting.protocol } : {}),
    ...(greeting.entry ? { entry: greeting.entry } : {}),
    ...(greeting.owner ? { owner: greeting.owner } : {}),
    ...(status?.activeJobs !== undefined ? { activeJobs: status.activeJobs } : {}),
    ...(status?.openWorkers !== undefined ? { openWorkers: status.openWorkers } : {}),
  };
}

export type BrokerStop =
  | { stopped: false }
  | { stopped: true; pid?: number; version?: string; closedWorkers?: number; exited: boolean };

/** Stop the broker of any version if it is idle; its idle worker processes close with it. A busy one
 * is left running and the error lists its pending work. */
export async function stopBroker(statePath: string): Promise<BrokerStop> {
  if(process.env.AGENTMUX_AGENT_ID)throw new Error('Only the external user may stop the broker');
  let token:string;
  try{token=(await readFile(brokerTokenPath(statePath),'utf8')).trim();}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {stopped:false};throw error;}
  const canonicalPath=await canonicalBrokerStatePath(statePath);
  const endpoint=brokerEndpoint(canonicalPath);
  let greeting:BrokerResponse;
  try{greeting=await hello(endpoint,token);}
  catch(error){if(notRunning(error))return {stopped:false};throw error;}
  // Any protocol: this is how an old broker is cleared out after an upgrade.
  const r=await requestBroker(endpoint,token,{type:'stop-idle'});
  if(!r.stopped){
    const work=await pendingWork(canonicalPath,greeting.owner?.instanceId);
    throw new BrokerBusyError('The broker ('+who(greeting)+') was not stopped: it has pending work'+
      (work.length?' ('+count(work.length,'job')+'):\n'+work.join('\n')+'\nLet it finish, or stop it with '+agentmuxCommand('cancel <job id>')+'; then run '+agentmuxCommand('broker stop')+' again.'
        :', such as a provider check. Retry in a minute.'));
  }
  writeLog(brokerLogPath(),'agentmux broker stop (pid '+process.pid+') stopped the idle broker '+who(greeting));
  const exited=await untilGone(endpoint,token).then(()=>true,()=>false);
  return {stopped:true,pid:greeting.owner?.pid,version:greeting.version,closedWorkers:r.closedWorkers,exited};
}

export async function stopIdleBroker(statePath:string):Promise<'stopped'|'not-running'>{
  return (await stopBroker(statePath)).stopped?'stopped':'not-running';
}
