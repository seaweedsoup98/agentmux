import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import lockfile from 'proper-lockfile';
import {
  BROKER_PROTOCOL,
  brokerEndpoint,
  brokerTokenPath,
  ensureBrokerToken,
  type BrokerRequest,
  type BrokerResponse,
} from './broker-protocol.js';
import type {
  ExecutionController,
  ExecutionOwner,
  ExecutionRequest,
  ExecutionStatus,
  ProviderName,
} from './types.js';
import type { ProviderHealthOptions } from './provider-health.js';

const CONNECT_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 8_000;
type BrokerPayload = BrokerRequest extends infer T ? T extends {id:string;token:string} ? Omit<T,'id'|'token'> : never : never;

export class BrokerExecutionController implements ExecutionController {
  private constructor(
    private readonly statePath: string,
    private readonly endpoint: string,
    private readonly token: string,
    private currentOwner: ExecutionOwner,
  ) {}

  get owner():ExecutionOwner { return this.currentOwner; }

  static async create(statePath: string): Promise<BrokerExecutionController> {
    const token = await ensureBrokerToken(brokerTokenPath(statePath));
    const canonicalPath = await canonicalBrokerStatePath(statePath);
    const endpoint = brokerEndpoint(canonicalPath);
    const owner = await ensureBroker(canonicalPath, endpoint, token);
    return new BrokerExecutionController(canonicalPath, endpoint, token, owner);
  }

  static fromExisting(statePath:string,endpoint:string,token:string,owner:ExecutionOwner):BrokerExecutionController {
    return new BrokerExecutionController(statePath,endpoint,token,owner);
  }

  async submit(request: ExecutionRequest): Promise<void> {
    await this.call({ type: 'run', request });
  }

  async cancel(jobId: string): Promise<void> {
    await this.call({ type: 'cancel', jobId });
  }

  async status(): Promise<ExecutionStatus> {
    const response = await this.call({ type: 'status' });
    return {
      mode: 'broker',
      owner: response.owner ?? this.owner,
      activeJobs: response.activeJobs ?? 0,
      endpoint: this.endpoint,
    };
  }

  async providers(options:ProviderHealthOptions={}) {
    const r=await this.call({type:'providers',options});
    if(!r.providers)throw new Error('Broker did not return provider health');
    return r.providers;
  }

  async models(provider:ProviderName,query?:string) {
    const r=await this.call({type:'models',provider,query});
    if(!r.models)throw new Error('Broker did not return a model catalog');
    return r.models;
  }

  async shutdown(): Promise<void> {
    // The broker intentionally outlives the MCP stdio client.
  }

  private async call(payload:BrokerPayload):Promise<BrokerResponse> {
    let response:BrokerResponse;
    try {
      response=await requestBroker(this.endpoint,this.token,payload);
    } catch(error) {
      // Application-level rejection is not a disconnected broker.
      if(error instanceof BrokerRejected)throw error;
      this.currentOwner=await ensureBroker(this.statePath,this.endpoint,this.token);
      response=await requestBroker(this.endpoint,this.token,payload);
    }
    if(response.owner)this.currentOwner=response.owner;
    return response;
  }
}

async function ensureBroker(
  statePath: string,
  endpoint: string,
  token: string,
): Promise<ExecutionOwner> {
  const existing = await hello(endpoint, token).catch(() => undefined);
  if (existing?.owner) return compatibleOwner(existing);

  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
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
    if (second?.owner) return compatibleOwner(second);

    const launch = await brokerLaunchSpec();
    const child = spawn(process.execPath, [...launch.nodeArgs, launch.script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        AGENTMUX_STATE_PATH: statePath,
        AGENTMUX_BROKER_ENDPOINT: endpoint,
        AGENTMUX_BROKER_TOKEN: token,
      },
    });
    child.unref();

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const response = await hello(endpoint, token).catch(() => undefined);
      if (response?.owner) return compatibleOwner(response);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Timed out starting detached agentmux broker');
  } finally {
    await release();
  }
}

function compatibleOwner(response: BrokerResponse): ExecutionOwner {
  if (!response.owner || response.protocol !== BROKER_PROTOCOL) {
    throw new Error('Incompatible agentmux broker protocol; close old agentmux sessions and let the old broker exit before upgrading');
  }
  return response.owner;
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
      payload.type==='providers' ? 45_000 : payload.type==='models' ? 20_000 : CONNECT_TIMEOUT_MS,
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

export async function stopIdleBroker(statePath:string):Promise<'stopped'|'not-running'>{
  if(process.env.AGENTMUX_AGENT_ID)throw new Error('Only the external user may stop the broker');
  let token:string;
  try{token=(await readFile(brokerTokenPath(statePath),'utf8')).trim();}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 'not-running';throw error;}
  const endpoint=brokerEndpoint(await canonicalBrokerStatePath(statePath));
  let greeting:BrokerResponse;
  try{greeting=await hello(endpoint,token);}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='ENOENT'||code==='ECONNREFUSED')return 'not-running';throw error;
  }
  compatibleOwner(greeting);
  const r=await requestBroker(endpoint,token,{type:'stop-idle'});
  if(!r.stopped)throw new Error('Broker still has pending work; wait or explicitly cancel the tasks first');
  return 'stopped';
}
