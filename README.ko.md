# agentmux

[English](README.md) | **한국어**

**Codex, Claude Code, Antigravity를 서로의 subagent로 사용하세요. 익숙한 coding-agent UI를 그대로 유지하면서 가능합니다.**

[![npm](https://img.shields.io/npm/v/%40jiho.ko%2Fagentmux?label=npm)](https://www.npmjs.com/package/@jiho.ko/agentmux)
[![CI](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml/badge.svg)](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

`agentmux`는 coding-agent CLI들을 연결하는 로컬 MCP orchestration layer입니다. Codex, Claude Code, Antigravity 중 원하는 도구를 control tower로 그대로 사용하면서, 다른 provider의 agent에게 작업을 위임하고 각 provider의 native session을 유지할 수 있습니다.

## 빠른 시작

**요구사항:** Node.js 20+와 지원하는 provider CLI 중 하나 이상(`codex`, `claude`, `agy`)이 설치되어 있어야 합니다.

안정적인 로컬 실행 파일을 한 번 설치하고 사용할 host를 설정합니다.

```bash
npm install -g '@jiho.ko/agentmux@latest'
agentmux setup
agentmux doctor
```

설치된 host 중 선택하거나 `agentmux setup --hosts codex,claude,antigravity`로 지정합니다. 세 provider에 공통인 Direct MCP 경로는 개인 orchestration skill과 AGY read-only agent를 설치합니다. 미로그인 provider도 설정할 수 있지만 실제 추론에는 유효한 인증과 사용량이 필요합니다. 임의의 CLI 설치, 로그인, 결제 방식 변경, 도구 승인 변경은 하지 않습니다.

기존 AgentMux plugin이 활성화되어 있으면 중복 방지를 위해 해당 host를 건너뜁니다. 전환하려면 기존 AgentMux plugin만 비활성화합니다. Native plugin은 선택 사항이며, 설치 실패 후 충돌할 plugin이 없다고 확인되면 Direct MCP로 전환합니다. Windows 및 로컬 후보판에는 Direct MCP를 권장합니다.

설정 후 native host 프로세스를 완전히 종료하고 다시 실행합니다. 필요 시 native 승인 UI에서 AgentMux의 필요한 도구만 허용합니다. "AGY subagent를 만들어 이 코드를 검토해"와 같이 지시합니다. MCP 등록으로 자동 실행되므로 재부팅 후에도 별도의 AgentMux 시작 명령이나 상시 서비스가 필요하지 않습니다. 중단된 작업을 자동 재실행하지는 않습니다.

## 왜 agentmux인가?

- **기존 agent UI를 그대로 사용합니다.** 별도의 multi-agent dashboard가 필요하지 않습니다. Codex, Claude Code, Antigravity 중 지금 쓰는 도구가 그대로 control tower가 됩니다.
- **하나의 작업에서 provider를 섞어 쓸 수 있습니다.** Codex가 Claude Code나 Antigravity에 일을 맡길 수 있고, managed agent가 다시 다른 provider의 child agent를 만들 수도 있습니다.
- **native conversation을 유지합니다.** Codex의 `thread_id`, Claude의 `session_id`, Antigravity의 `conversation_id`를 보존하므로 같은 provider-native session에서 이어서 작업할 수 있습니다.
- **위임한 작업이 쉽게 끊기지 않습니다.** 기본적으로 job은 detached local broker가 실행하며, message, delegation, orchestration event는 MCP/UI process가 재시작되어도 유지됩니다.
- **병렬 작업의 파일 충돌을 줄일 수 있습니다.** 쓰기 권한이 있는 agent들을 Git worktree로 분리하고, 변경사항을 base workspace에 적용하기 전에 diff/apply를 명시적으로 검토할 수 있습니다.
- **기존 provider 인증을 그대로 사용합니다.** agentmux는 설치된 provider CLI를 호출하며 provider credential 자체를 저장하지 않습니다.
- **세 환경을 같은 명령으로 설정합니다.** Direct MCP와 개인 skill을 공통 지원하고 native plugin은 선택 사항입니다.

## 사용 예시

### Cross-provider control tower

가장 익숙한 agent를 supervisor로 두고 전문 작업을 다른 provider에 맡깁니다.

```text
Codex를 control tower로 사용해.
Claude Code에게 API 설계를 리뷰하게 해.
Antigravity에게 구현의 edge case를 점검하게 해.
둘 다 끝나면 의견이 다른 부분을 비교해서 정리해.
```

### 독립적인 병렬 리뷰

같은 문제를 여러 provider가 독립적으로 검토하게 한 뒤 비교합니다.

```text
이 pull request를 Codex reviewer 한 명과 Antigravity reviewer 한 명에게 맡겨.
서로 독립적으로 검토하게 한 뒤 결과를 비교해.
```

### 구현자 + 리뷰어 분리

구현과 검증을 서로 다른 agent에 맡깁니다.

```text
Claude Code에게 isolated worktree에서 구현을 맡겨.
그 결과 diff를 main workspace에 적용하기 전에 Codex가 리뷰하게 해.
```

### 오래 걸리는 위임 작업

한 UI에서 작업을 시작한 뒤 해당 UI나 MCP process가 종료되더라도 local broker가 실행 소유권을 유지할 수 있습니다. 이후 shared state, job, delegation, event API를 통해 다시 확인할 수 있습니다.

## 등록된 agent (0.3)

사용할 agent를 Windows tray나 CLI에서 한 번 등록합니다. 등록할 때 각 agent에게 모델과 thought level 목록을 직접 물어보며(prompt를 보내지 않으므로 quota를 쓰지 않음), 기본 모델은 반드시 정해야 합니다.

```bash
agentmux agents register antigravity --model "gemini 4 neon" --thought high
agentmux agents register codex --model "6 luna" --thought medium
agentmux agents set-default codex --model "5.6 luna"
agentmux agents disable claude
agentmux agents list
```

Registry(`~/.agentmux/agents.json`)가 없으면 v0.2처럼 설치된 모든 provider를 headless CLI로 사용합니다.

### 모델명을 대충 말해도 인식

등록된 agent는 모든 provider에서 agent가 직접 알려준 목록을 기준으로 모델명을 맞춥니다.

```text
"gemini 4 neon", "agy gemini 4 neon high"   -> gemini-4-neon (+ thought level high)
"6 luna", "codex 6 luna"                     -> gpt-6-luna
"opus", "claude opus 5.5"                    -> Opus 항목
```

버전 숫자는 정확히 일치해야 합니다. 모델을 말하지 않으면 등록 시 정한 기본값을 씁니다. 목록에 없거나, 여러 개가 매칭되거나(예: AGY의 "gemini 4"), 기본값이 없으면 `spawn`이 후보와 함께 `status: needs_input`을 반환합니다. 아무것도 실행되지 않고 quota도 쓰지 않으며, control tower가 사용자에게 다시 묻습니다.

## Native transport

| Provider | 0.3 transport | Native session | 작업 중 승인 요청 |
| --- | --- | --- | --- |
| Antigravity | Agent Client Protocol (`agy acp`) | `conversation_id` | ✓ |
| Codex | Codex app-server (공식 JSON-RPC) | `thread_id` | ✓ |
| Claude Code | headless CLI (`claude -p`, 0.2와 동일), `claude-agent-acp` 선택 사항 | `session_id` | – |

관리되는 session마다 agent process 하나를 turn 사이에 유지하고, 10분 동안 쓰지 않으면 닫습니다. 이후 turn은 native session을 이어서 사용합니다. Tool 호출, plan, context window 사용량과 비용은 job(`status`, `wait`, `team_status`)과 event stream에 기록됩니다.

Claude Code와 Codex(app-server transport) worker는 설정에 있는 모든 MCP server가 아니라 AgentMux MCP server만 불러옵니다. 개인 MCP server가 많으면 worker turn마다 tool 정의만으로 10만 token 넘게 늘어날 수 있기 때문입니다. Claude worker는 `--strict-mcp-config`를 쓰고, Codex worker는 내 MCP server, plugin, ChatGPT app을 끄고 AgentMux를 실행 중인 버전으로 지정한 채 thread를 시작합니다(`config.toml`은 바뀌지 않고, service tier 같은 다른 설정은 유지됩니다). worker가 내 MCP server도 써야 하면 `agentmux agents worker-mcp claude user` 또는 `agentmux agents worker-mcp codex user`를 실행하고, 기본값으로 돌리려면 `... agentmux`를 실행하세요. 다른 transport로 등록한 Codex는 내 server를 그대로 불러옵니다. 이 설정은 agent registry와 별도로 `~/.agentmux/settings.json`에 저장됩니다. 다른 ACP worker(자체 설정에 AgentMux가 이미 등록된 AGY 제외)는 session에서 AgentMux server를 받으므로 `whoami`, `message_send`, `spawn`도 호출할 수 있습니다.

### 부모 agent가 승인

Worker가 권한(파일 수정, 명령 실행)을 요청하면 그 worker를 시작한 쪽, 즉 부모 agent나 control tower session에 요청이 갑니다. `wait`가 `permissions`와 함께 바로 반환되고, `permission_request` 메시지가 전달되며, 쉬고 있는 부모 agent는 깨어납니다. 부모는 `permission_respond(request_id, option_id)`로 답합니다.

- Access ceiling이 먼저 결정합니다. read-only worker의 쓰기는 항상 거부되고, `full` worker는 자동 승인됩니다.
- 부모는 자기 access를 넘는 요청을 승인할 수 없습니다. Codex의 sandbox 밖 실행 요청은 `full`이 필요합니다. `allow_always`는 full access 부모에게만 제시됩니다.
- 10분 안에 답이 없으면 자동으로 거부됩니다.

### 실행해두고 이어서 대화하기 (Claude Code)

Claude Code control tower는 작업을 맡긴 뒤 turn을 끝내고, 결과가 도착하면 같은 대화를 이어갈 수 있습니다. Claude의 background task와 같은 방식입니다. AgentMux가 job 결과와 권한 요청을 Claude Code channel event로 보내줍니다. Channel은 Claude Code research preview이므로 직접 켜야 합니다.

```bash
agentmux setup --hosts claude --claude-channel
claude --dangerously-load-development-channels server:agentmux
```

켜져 있으면 spawn 결과에 `continuation: "push"`가, 아니면 `"wait"`가 표시됩니다. Codex와 Antigravity host는 진행 상황을 보며 계속 기다립니다.

## Windows tray

```bash
agentmux tray install            # Windows 시작 시 실행하려면 --autostart
```

Tray에서 agent를 등록·해제하고(기본 모델과 thought level 선택), 나중에 기본값을 바꾸고, agent별 사용량과 실행 중인 session, 대기 중인 권한 요청을 볼 수 있습니다. Windows에 기본 포함된 .NET Framework 4.8 기반의 작은 WinForms 앱이며, `agentmux agents ... --json`과 `agentmux tray-snapshot --json`으로 AgentMux와 통신합니다. 작업을 맡기거나 권한을 승인하지는 않습니다.

## 동작 구조

```text
          기존에 사용하던 coding-agent UI
       Codex / Claude Code / Antigravity
                     |
                agentmux MCP
                     |
          local orchestration runtime
          /          |           \
       Codex       Claude     Antigravity
       worker      worker        worker
```

interactive host는 외부 control tower로 남을 수 있고, managed agent가 다시 child agent들을 감독하는 구조도 가능합니다. agentmux는 별도의 UI를 만드는 대신 shared session, delegation, messaging, event, execution, workspace layer를 제공합니다.

> **상태:** early alpha입니다. 0.3 native transport는 Windows에서 AGY 1.5.21(ACP)과 Codex 0.155.1(app-server)로 실제 검증했고, Claude Code 실제 검증은 아직입니다. CLI 명령은 앞으로 일부 변경될 수 있습니다.

## 현재 제공 범위

MCP server는 provider-neutral session API를 제공합니다.

- `spawn` / `spawn_many` — 하나 이상의 agent session을 만들고 job을 비동기로 시작
- `send` — 같은 provider-native conversation을 이어서 실행
- `whoami` — managed worker 또는 독립 MCP mailbox identity 확인
- `session_register` — 직접 연 host를 이름으로 연결(필요한 경우만)
- `message_send`, `inbox`, `message_ack` — worker 및 독립 host 간 메시지 저장·수신 대기·확인
- `delegate`, `delegation_list`, `delegation_accept`, `delegation_complete`, `delegation_cancel` — 명시적인 작업 위임과 소유권 추적
- `events` / `events_wait` — MCP host 간 공유되는 durable ordered orchestration history
- `status` — agent와 최신 job 상태 확인
- `result` / `wait` — 결과 조회 또는 여러 job 대기
- `list` — local session 목록
- `kill` — 실행 중 job 취소 및 session 종료
- `team_create`, `team_status`, `team_list` — session 그룹과 supervision 구조 관리
- `providers` — 실제 실행 owner의 CLI·인증·capability·관측 quota·cooldown 확인
- `models` — provider model 이름 확인. Antigravity는 `agy models`에서 실제 목록을 동적으로 읽고 자연어식 모델명을 canonical slug로 해석
- `doctor` — broker/host 상태 및 MCP 설정 비교
- `recover` — 중단 job의 명시적 재시도·재개·인수인계

각 provider의 native session ID를 그대로 보존합니다.

| Provider | CLI | Native session ID |
| --- | --- | --- |
| Codex | `codex exec --json ... -` | `thread_id` |
| Claude Code | `claude -p --output-format stream-json --verbose` | `session_id` |
| Antigravity | `agy --input-format stream-json --output-format stream-json` | `conversation_id` |

## Main agent와 subagent

`agentmux`는 특정 model을 main agent로 고정하지 않습니다.

team에 `supervisorAgentId`가 없다면 interactive MCP host가 control tower입니다.

```text
사용자
 |
Codex UI                 <- external supervisor
 |
agentmux team
 |- Claude reviewer
 |- Antigravity implementer
 `- Codex researcher
```

managed agent도 child를 감독할 수 있습니다. provider subprocess는 `AGENTMUX_AGENT_ID`, `AGENTMUX_TEAM_ID`, `AGENTMUX_PARENT_AGENT_ID`, `AGENTMUX_ROLE`을 상속합니다. 해당 coding agent가 설정된 agentmux MCP server를 실행하면 `whoami`가 inherited identity를 해석하고, nested `spawn`은 자동으로 같은 team 안에 child를 만듭니다.

managed agent의 권한은 team 단위로 제한됩니다. 같은 team의 agent를 확인하고 메시지를 보낼 수 있으며, 자신의 inbox만 읽고 자신 또는 descendant만 중지할 수 있습니다. 반면 inherited agent ID가 없는 외부 Codex/Claude Code/Antigravity UI는 unrestricted control tower로 동작합니다.

이 경계는 coordination boundary이며 OS-level security sandbox는 아닙니다.

같은 머신의 여러 agentmux MCP process가 동일한 state를 안전하게 공유할 수 있습니다. state mutation은 inter-process filesystem lock으로 직렬화되고 atomic replacement 방식으로 저장됩니다.

provider job은 기본적으로 job을 시작한 MCP stdio process가 아니라 작은 detached local broker가 소유합니다. 따라서 Codex UI, Claude Code UI, Antigravity UI와 nested managed agent가 같은 local execution owner를 공유할 수 있고, 작업을 시작한 UI나 MCP process가 종료되더라도 위임된 작업이 계속 실행될 수 있습니다.

broker는 local Unix socket 또는 Windows named pipe와 state별 capability token을 사용하며, 일정 시간 idle 상태가 지속되면 자동 종료됩니다.

broker를 시작하지 못하면 agentmux는 MCP-owned execution으로 fallback하며, `runtime_status`에서 현재 mode를 확인할 수 있습니다. `AGENTMUX_EXECUTION=local`을 설정하면 이 fallback 방식을 명시적으로 강제할 수 있습니다.

## 요구사항

- Node.js 20+
- provider CLI는 모두 선택 사항입니다. 실제로 사용할 worker만 설치하면 됩니다: `codex`, `claude`, `agy`
- Git은 worktree isolation/integration을 사용할 때만 필요합니다.

따라서 Codex + Antigravity만 사용하는 설치, Claude Code만 사용하는 설치, provider 없이 agentmux만 먼저 설치한 상태도 모두 유효합니다.

## 설치 상세

일반적인 설치는 이 문서 상단의 **빠른 시작**을 사용하면 됩니다. 아래 내용은 direct MCP fallback과 개발 환경용 설치를 설명합니다.

### Direct MCP fallback

plugin 대신 MCP server를 직접 등록하고 싶다면 다음을 사용합니다.

```bash
npx -y '@jiho.ko/agentmux@latest' setup
```

또는 CLI를 전역 설치할 수 있습니다.

```bash
npm install -g '@jiho.ko/agentmux'
agentmux setup
```

scoped package를 따옴표로 감싼 이유는 PowerShell과 POSIX shell 모두에서 같은 명령을 그대로 붙여넣을 수 있게 하기 위해서입니다.

### 개발용 local checkout

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux
npm install
npm run build
npm link
agentmux setup
```

interactive setup은 설치된 Codex, Claude Code, Antigravity host를 감지하고 어떤 host를 설정할지 묻습니다. non-interactive 예시는 다음과 같습니다.

```bash
agentmux setup --hosts codex,antigravity
agentmux setup --hosts claude
agentmux setup --yes
agentmux setup --hosts codex,antigravity --dry-run
```

setup은 각 host의 native 설정 경로를 사용합니다.

- Codex: `codex mcp add`
- Claude Code: user-scope `claude mcp add`
- Antigravity: `~/.gemini/config/mcp_config.json`의 `mcpServers.agentmux`만 merge

기존 Antigravity MCP 항목과 관계없는 JSON key는 그대로 보존됩니다. host에 native agentmux plugin이 이미 설치되어 있으면 setup은 중복 tool을 피하기 위해 direct MCP를 추가하지 않습니다.

설정 후 다음으로 확인할 수 있습니다.

```bash
agentmux doctor
agentmux doctor --json
```

### Provider 상태와 인증

`agentmux doctor`는 모든 provider를 필수 dependency로 취급하지 않고, 설치 상태와 인증 상태를 분리해서 보여줍니다.

대표적인 상태는 다음과 같습니다.

- `ready`: CLI가 설치되어 있고 inference를 발생시키지 않는 auth status 확인 결과 로그인 상태
- `auth_required`: CLI는 설치되어 있지만 로그인이 필요함
- `installed`: CLI는 설치되어 있지만 실제 model request 없이 인증 상태를 확인할 수 없음
- `missing`: CLI가 설치되어 있지 않음
- `unhealthy`: status probe 자체가 예상치 못하게 실패함

Codex는 `codex login status`, Claude Code는 `claude auth status`를 사용합니다. Antigravity에는 quota를 사용하지 않는 문서화된 shell auth-status 명령이 없으므로, doctor는 model request를 발생시키거나 browser login을 열지 않고 auth를 `unknown`으로 표시합니다. 실제 headless Antigravity 실행이 최종적인 auth 확인 수단입니다.

provider가 없다면 doctor는 임의로 소프트웨어를 설치하지 않고 공식 설치 명령을 출력합니다. provider 설치는 PATH, shell profile, system state를 변경할 수 있기 때문에 명시적인 사용자 동작으로 남겨둡니다.

인증이 만료되면 agentmux가 provider credential을 저장하거나 복구하지 않습니다. provider 자체를 이용해 다시 로그인하세요.

```text
Codex:       codex login
Claude Code: claude auth login
Antigravity: agy를 interactive하게 한 번 실행해 로그인
```

runtime에서 executable 누락이나 인증 오류로 보이는 실패가 발생하면 대응 방법도 함께 표시합니다.

npx cache에서 setup을 실행하면 임시 cache 경로 대신 안정적인 npm launcher와 정확한 package 버전을 등록합니다. 로컬 checkout/전역 설치는 Node와 빌드 entry의 절대경로를 사용합니다. 업데이트 시 기존 host와 idle broker를 종료한 뒤 런타임을 전환합니다.

## Provider 호환성과 복구

AgentMux는 CLI를 임의로 설치하거나 로그인하지 않으며, OAuth 토큰을 직접 저장·갱신하지 않습니다. 작업 실행 전 실제 실행 owner에서 CLI 경로, 인증, 지원 기능을 검사합니다. 인증이나 capability를 확인할 수 없는 경우는 unknown으로 구분하며 실제 실행 성공을 보장하지 않습니다.

- `providers(refresh=true,details=true)`로 CLI 및 인증 상태, 광고된 기능을 갱신합니다. help flag 존재 자체가 OS-level 권한 enforcement를 보장하지는 않습니다.
- `providers(usage=true)`는 필요할 때만 Codex 공식 App Server quota RPC, Claude stream event 또는 선택적 statusline feed, 지원이 확인된 AGY native /usage 보고서를 조회합니다. 미확인 값을 추정하지 않으며 관측 시각·stale 여부를 표시합니다.
- 오류의 code, phase, evidence source, action, safeToRetry와 가능한 reset 시각을 반환합니다. 일반적인 429만으로 구독 quota 소진이라고 단정하지 않습니다. cooldown은 provider·local execution profile·model 기준의 보수적 관측입니다.
- 실행 전 안전한 probe만 최대 두 번 재시도합니다(30초 예산). 실제 model turn은 자동 재실행하지 않습니다. 실패한 turn의 후속 대기 작업을 차단하고 원래 작업·native ID·부분 응답·도구 활동 증거를 보존합니다.
- 기본 fallbackPolicy는 suggest이며, 명시한 provider를 자동 변경하지 않습니다. auto는 fallbackProviders 명시, provider 전용 model/effort 미지정, 구독 인증 확인 및 알려진 API override 없음, 최초 native turn 실행 전 실패 조건에서만 동작합니다. 모든 native 설정의 결제 방식까지 보증하는 기능은 아닙니다.
- recover는 retry(실행 전 실패), resume(기존 native session에 남은 작업 지시), handoff(명시한 provider의 새 session)를 지원합니다. 실행 이후에는 효과를 검토하고 effects_checked=true를 명시해야 합니다. unknown 실행은 외부 control tower가 종료와 효과를 확인해야 합니다. 이전 작업과 새 복구 job은 연결되며, 같은 logical worker와 workspace/access를 유지합니다. 이전 provider의 native session ID를 다른 provider로 전달하지 않습니다.

```json
{"job_id":"j_example","mode":"retry","refresh_auth":true}
{"job_id":"j_example","mode":"resume","prompt":"남은 검토만 이어서 수행","effects_checked":true}
{"job_id":"j_example","mode":"handoff","provider":"claude","prompt":"기존 결과를 확인하고 남은 작업 수행","effects_checked":true}
```

같은 original job에 중복 recover를 요청하면 기존 복구 job을 반환합니다. 그 복구 job이 실패했다면 새로운 실패 job ID를 대상으로 판단합니다. 복구 prompt와 부분 응답은 제한된 크기로 local state에 남으므로 state 파일을 보호해야 합니다.

### 로컬 진단 명령

```sh
agentmux doctor --json
agentmux doctor --usage
agentmux broker stop
```

CLI 설치나 PATH 변경 후 기존 broker와 shell 환경이 다를 수 있습니다. 활성 작업을 먼저 완료하거나 취소하고, 이전 host를 닫은 뒤 idle broker를 종료하고 새 shell에서 host를 다시 실행합니다. broker stop은 pending 작업이 있으면 거부합니다. 절대경로 override는 AGENTMUX_CODEX_PATH, AGENTMUX_CLAUDE_PATH, AGENTMUX_AGY_PATH를 사용합니다. MCP status는 저장 상태 조회이며 orphan process 종료를 증명하지 않습니다.

Claude statusline의 native JSON을 기존 script에서 `agentmux usage capture-claude`에 전달할 수 있습니다. 지원되는 rate-limit 항목만 기록하며 기존 설정을 변경하거나 인증 파일을 읽지 않습니다. 관측값이 없으면 unknown으로 유지합니다.

자세한 실제 provider 검증은 [검증 절차](docs/VALIDATION.md)를 참고하세요.

## Native plugin

repository는 세 provider의 선택적 native plugin bundle을 포함합니다. Direct MCP 대신 native plugin을 선택할 경우:

```bash
npx -y '@jiho.ko/agentmux@latest' plugins install
```

### Codex / OpenAI

직접 설치할 경우 다음과 같습니다.

```bash
codex plugin marketplace add seaweedsoup98/agentmux --ref main
codex plugin add agentmux@agentmux
```

repository marketplace는 `.agents/plugins/marketplace.json`, plugin bundle은 `plugins/codex`에 있습니다.

### Claude Code

직접 설치할 경우 다음과 같습니다.

```bash
claude plugin marketplace add seaweedsoup98/agentmux@main --scope user
claude plugin install agentmux@agentmux --scope user
claude plugin enable agentmux@agentmux --scope user
```

Claude marketplace는 `.claude-plugin/marketplace.json`, plugin bundle은 `plugins/claude`에 있습니다.

### Antigravity

공통 installer는 npm package 안에 포함된 plugin bundle을 자동으로 사용합니다. repository checkout에서 직접 설치하는 경우 다음과 같습니다.

```bash
agy plugin install ./plugins/antigravity
```

plugin bundle은 `plugins/antigravity`에 있습니다.

세 native plugin은 orchestration skill과 동일 버전으로 고정된 published MCP runtime을 실행합니다. direct MCP registration과 native plugin 설치는 서로 다른 integration 방식입니다. 기존 direct MCP에서 plugin으로 옮길 때는 `--replace-mcp`를 사용하면 중복 tool 노출을 피할 수 있습니다.

## 개발

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux
npm install
npm run check
```

stdio 기반 MCP server를 실행하려면:

```bash
npm run dev
```

server는 local session metadata를 `~/.agentmux/state.json`에 저장합니다. 다른 위치를 쓰고 싶으면 `AGENTMUX_HOME`을 설정하세요.

local agentmux MCP process들은 동일한 state store를 공유합니다. read는 최신 snapshot을 사용하고, mutation은 process-safe lock과 atomic file replacement를 통해 저장됩니다. Windows에서 일시적인 replace 실패가 발생하면 non-atomic delete-and-rewrite로 fallback하지 않고 재시도합니다.

실행 중인 job은 owner PID/instance를 기록하므로, 다른 MCP host가 시작되더라도 살아 있는 host가 소유한 작업을 잘못 recover하거나 overwrite하지 않습니다.

## 예시

MCP server가 host에 등록되어 있으면 host agent에게 자연어로 다음처럼 요청할 수 있습니다.

```text
이 작업을 위한 team을 만들어.
Antigravity agent 두 개를 띄워서 이 repository를 서로 독립적으로 리뷰하게 해.
그 다음 Codex agent 하나를 사용해서 두 결과를 비교하고 공통 결론을 정리해.
```

host는 계속 control tower 역할을 하고, `agentmux`는 runtime/session layer를 제공합니다.

### Agent-to-agent messaging

managed child는 `whoami`로 자신과 team을 확인하고, `team_status`로 peer를 볼 수 있습니다. `send`는 자신의 managed session을 이어서 실행하거나 external control tower가 session을 resume하는 용도입니다. peer-to-peer 작업 전달에는 attributed message 또는 tracked delegation을 사용합니다.

```text
message_send(
  to_agent_id="<peer>",
  message="repository interface를 변경했어. 구현을 이 변경사항 기준으로 맞춰줘.",
  wake=false
)
```

message는 delivery 전에 state에 저장됩니다. `wake=false`면 peer inbox에 unread 상태로 남습니다. managed worker의 `wake=true`만 다음 turn을 FIFO 대기열에 등록합니다. 독립 host에는 inbox로 전달합니다. 등록이나 실행 시작은 읽음 확인과 다릅니다. `message_ack` 또는 `inbox(mark_read=true)`로 확인합니다.

wake job은 detached broker가 소유하므로 이를 시작한 MCP host보다 오래 실행될 수 있습니다. 현재 turn이 결과에 의존한다면 `wait`를 호출하고, 그렇지 않다면 위임된 작업을 계속 실행시킨 뒤 job status나 durable event stream으로 나중에 확인할 수 있습니다.

```text
inbox(unread_only=true)
message_ack(message_ids=["msg_..."])
```

별도의 agentmux UI 없이도 agent 간 통신이 가능합니다.

### Tracked delegation

단순 coordination에는 message를 사용하고, 작업의 소유권과 완료 상태를 관리해야 할 때는 delegation을 사용합니다.

```text
delegate(
  to_agent_id="<specialist>",
  task="provider adapter를 검토하고 구체적인 결함을 보고해.",
  wake=true
)
```

delegation은 target이 수락하기 전 `pending`, 작업 중에는 `active`, 완료되면 `completed` 또는 `canceled`가 됩니다. `wake=true`면 message, delegation, queued turn을 하나의 transaction에서 연결합니다. turn이 실행 대상으로 확정되거나 명시적으로 수락되면 delegation이 active가 됩니다.

managed agent는 같은 team 안에서만 delegation할 수 있습니다. assigned agent가 명시적으로 accept/complete할 수 있고, sender 또는 receiver는 terminal state가 아닌 delegation을 cancel할 수 있습니다. delegation transition은 durable event stream에도 기록됩니다.

### Durable orchestration event

중요한 lifecycle transition은 process-safe ordered event stream에도 기록됩니다. event는 monotonic `seq` cursor를 사용하며 team 생성, agent spawn/stop, job create/start/complete/cancel, message delivery/read/wake, workspace integration, bounded provider progress 등을 포함합니다.

```text
events(after_seq=0, team_id="<team>")
events_wait(after_seq=42, timeout_ms=30000)
```

`events_wait`는 tight polling 대신 bounded long-poll을 사용합니다. cursor도 동일한 transactional state store에 저장되므로 Codex UI, Claude Code UI, Antigravity UI, nested managed agent가 서로 다른 agentmux MCP process에 연결되어 있어도 같은 orchestration history를 볼 수 있습니다. managed agent는 자신의 team 범위로 제한됩니다.

event stream은 의도적으로 metadata 중심입니다. message body, assistant text delta, command 내용, raw provider stdout은 event에 복제하지 않습니다. 상세 내용은 inbox/job API에 남습니다.

provider adapter는 필요한 structured progress만 정규화합니다.

- Codex `exec --json`: response text를 제외한 item start/completion
- Claude Code `stream-json`: tool-use / tool-result transition
- Antigravity `stream-json`: response 외 step state transition

이들은 `provider.progress`, `provider.tool_started`, `provider.tool_completed` event로 저장됩니다. 1초 이내의 완전히 동일한 중복 event는 합쳐지고, durable event journal은 무한히 커지지 않도록 bounded 상태로 유지됩니다.

## 기존 agent UI 안에서 완료 확인 및 통신

별도의 AgentMux 사용 화면이나 monitor 명령은 없습니다. 평소 사용하는 host에서 자연어로 위임하면 MCP `spawn` / `spawn_many`와 `wait`를 사용합니다. 실제 도구 활동, 공개 부분 응답, 최종 상태를 반환합니다. host가 progress token을 제공하면 MCP 진행 알림을 보내며, Control Tower는 5초 단위로 대기하면서 새로 관측한 활동을 메시지로 알립니다. Progress token 없이 대기 시간을 생략하면 기본값은 5초입니다. 네이티브 턴의 종료 상태와 요청한 작업의 실제 결과를 함께 확인합니다.

MCP에서 생성된 job은 요청자의 mailbox로 종료 결과를 자동 전송합니다. 성공·실패·차단·취소·결과 불명확을 구분하고 job ID와 제한된 응답/오류 내용을 남깁니다. job의 terminal transition과 함께 한 번만 저장되며 새 작업을 깨우지 않습니다. 전체 결과는 `result`에서 조회하고 수신 확인은 명시적으로 처리합니다. 요청자가 먼저 turn을 끝내도 메시지는 다음 inbox 호출까지 보존됩니다.

### 직접 연 독립 agent끼리 소통

동일한 AgentMux state를 사용하는 별도의 native host 프로세스 두 개를 엽니다. 예:

- Codex: "이 세션을 optimizer라는 이름으로 등록해."
- AGY: "이 세션을 reviewer로 등록하고 메시지를 기다려."
- Codex: "reviewer에게 내 formulation을 검토하라고 메시지를 보내."
- AGY: "발견한 반례를 optimizer에게 전달해."

host가 `session_register(name,provider)`, 기존 `list`, `message_send(to_agent_id,message)`, `inbox(wait_ms,mark_read)`를 호출합니다. 등록한 이름이나 ID를 주소로 사용합니다. 주소는 MCP 연결에 묶이며 provider-native conversation ID가 아닙니다. 여러 채팅이 동일한 MCP 연결을 공유하면 구분할 수 없으므로 독립 프로세스에서 서로 다른 mailbox ID가 생성되는지 확인합니다. 기존 연결이 종료된 후 명시적 session_id로 재연결할 수 있습니다.

수신 host는 inbox에서 한 번에 최대 60초 대기하고, 사용자가 허용한 범위 안에서 반복합니다. 읽음 확인 전까지 메시지가 남습니다. 종료되거나 대기하지 않는 세션도 다음 MCP inbox 요청에서 메시지를 받습니다. 표준 MCP만으로 모든 native UI에서 새 model turn을 강제 시작할 수는 없습니다. `wake=true`는 managed worker에만 적용되며 독립 host에서는 메시지를 저장하고 wake 미지원 사실을 반환합니다. 세션 강제 인수, 키보드 입력 조작, 비공개 API, 상시 모델 polling, 자동 회신 루프는 사용하지 않습니다.

MCP status/result로 provider-native ID와 workspace, 활동을 확인합니다. 종료된 대화는 지원되는 native UI에서 볼 수 있으며 동시에 같은 세션을 재개하지 않습니다. Windows의 AgentMux 소유 하위 프로세스는 숨김 창 설정을 사용하되 native 로그인·승인 UI는 provider가 관리합니다.

## Workspace isolation

spawn된 각 agent는 `workspace: shared | worktree | auto`를 사용할 수 있습니다.

- `shared`: 지정한 working directory를 그대로 사용
- `worktree`: `~/.agentmux/worktrees/<agent-id>` 아래에 detached Git worktree 생성
- `auto`: 기본값. read-only agent는 shared workspace를 사용하고, writable agent가 동시에 여러 개 실행되는 상황에서는 자동으로 격리

worktree는 Git `HEAD`에서 생성되며 정확한 base commit을 agent session에 기록합니다. local edit을 조용히 누락시키는 일을 막기 위해 dirty repository에서는 worktree 생성을 거부합니다. 먼저 commit/stash하거나 명시적으로 `shared`를 선택하세요.

control tower는 isolated writable work를 명시적으로 확인하고 반영할 수 있습니다.

```text
workspace_status(agent_id="<agent>")
workspace_diff(agent_id="<agent>")
workspace_apply(agent_id="<agent>")
kill(agent_id="<agent>")
workspace_cleanup(agent_id="<agent>", force=true)
```

`workspace_diff`는 temporary Git index를 이용해 하나의 base-relative patch를 만듭니다. committed, staged, unstaged, deleted, untracked file을 포함하면서 agent의 실제 index는 변경하지 않습니다.

`workspace_apply`는 external control tower에서만 사용할 수 있으며 dirty base repository를 거부하고 `git apply --check`를 실행합니다. 자동 merge는 수행하지 않습니다.

cleanup은 session이 종료된 뒤에만 가능하고, dirty isolated worktree는 명시적인 `force=true`가 필요합니다.

이 구조는 parallel writer의 작업을 재현 가능하게 유지하면서 최종 integration 권한은 interactive control tower에 남깁니다.

## 경량 runtime 및 실행 제한

- 일반 작업은 `spawn` 또는 `spawn_many` 후 `wait`로 처리합니다. 독립 병렬 작업은 자동으로 team을 구성합니다.
- turn별 실행 기한 기본 30분, 최대 중첩 깊이 4, agent별 pending turn 최대 16개, 전체 pending job 기본 32개(`AGENTMUX_MAX_PENDING_JOBS`로 변경 가능).
- UTF-8 stdin으로 prompt를 전달하며, 단일 broker scheduler와 기존 JSON state를 사용합니다.
- `queued`는 저장되었으나 미실행, `running`은 실행 대상으로 확정된 상태, `unknown`은 장애 이전 실행 결과가 불확실한 상태입니다. 불확실한 작업을 자동 재실행하지 않습니다.
- `wait`의 timeout은 실행을 취소하지 않습니다. `kill`로 취소를 요청하고 실행 종료를 확인한 뒤 workspace를 정리합니다.
- provider 경로 override(`AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH`)가 없는 파일을 가리키면 PATH의 CLI를 대신 사용하고, `doctor`와 tray가 오래된 변수를 경고합니다.
- 0.2.x 또는 0.3.0에서 0.4로 업데이트: 0.4 host는 다른 protocol의 idle broker를 찾으면 종료하고 자신의 broker를 시작합니다. 진행 중인 작업이 있는 broker는 그대로 두고 알려 줍니다. 작업이 끝난 뒤 다시 시도하세요. host가 아직 다른 AgentMux 버전(오래된 checkout 또는 없는 파일)을 실행하면 `agentmux doctor`와 tray가 경고합니다. 원하는 버전에서 `agentmux setup`을 실행하고 host를 다시 시작하세요. setup은 기존 Claude Code user entry를 env를 유지한 채 그 자리에서 갱신합니다.
- 0.1.x에서 업데이트할 때는 기존 host를 닫고 이전 broker가 종료된 뒤 0.2.0을 시작합니다. 비호환 broker protocol은 거부됩니다.

## Access mode

`spawn`은 provider-neutral access mode를 받습니다. adapter는 각 provider의 가장 가까운 native 동작으로 매핑합니다.

| agentmux | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| `read-only` | `read-only` sandbox | `dontAsk`, Read·Glob·Grep과 AgentMux tool만 허용(worker가 내 MCP server를 불러오면 `plan`) | `plan` + sandbox + read-only tool profile |
| `workspace-write` | `workspace-write` sandbox | `acceptEdits`, AgentMux tool 사전 허용 | `accept-edits` + terminal sandbox |
| `full` | `danger-full-access` | permission prompt 생략 | `accept-edits` + permission prompt 생략 |

Antigravity의 `read-only`는 plugin에 포함된 `agentmux-readonly` custom agent를 사용합니다. 이 profile의 native tool allowlist에는 repository 읽기 도구(`view_file`, `list_dir`, `find_by_name`, `grep_search`)만 포함되고, `run_command`와 native 파일 쓰기 도구는 제외됩니다. AgentMux MCP 호출을 위해 MCP를 상속하므로 provider 권한 정책에서 AgentMux만 허용하고 기타 쓰기 가능 MCP 도구는 차단해야 합니다. 따라서 headless 환경에서 단순 파일 읽기를 위해 shell command 승인을 요구하는 경로를 피하면서 실제 read-only 검토를 유지합니다.

이 매핑은 의도적으로 보수적으로 설계되어 있으며 provider 간 security model이 완전히 동일하다는 뜻은 아닙니다.

## 설계 원칙

1. 기존 Codex, Claude Code 또는 다른 MCP-host UI를 그대로 사용합니다.
2. main/subagent 관계를 model 속성이 아니라 session 관계로 취급합니다.
3. provider session을 stateless API call로 평탄화하지 않고 native session을 유지합니다.
4. workspace isolation은 선택적으로 사용하고, `auto`는 동시 writable agent가 있을 때만 자동 격리합니다.
5. core는 작게 유지합니다. worktree, messaging policy, richer supervision은 provider adapter 위 계층에 둡니다.

## 의도적으로 하지 않는 것

runtime을 작게 유지하기 위해 agentmux는 다음 기능을 의도적으로 추가하지 않습니다.

- 별도 multi-agent UI — 기존 Codex, Claude Code, Antigravity UI를 그대로 사용
- workflow/task-DAG DSL — nested agent와 tracked delegation으로 작업 ownership을 표현
- 두 번째 push/message transport — `events_wait`을 shared long-poll primitive로 사용
- 자동 worktree merge — control tower가 isolated change를 직접 확인하고 적용
- core 내부의 provider-specific workflow abstraction — provider adapter는 execution/session/progress normalization까지만 담당

named role은 persistent template이 아니라 가벼운 session metadata로 유지합니다.

## 실제 provider 검증

일반 CI는 deterministic fake provider executable을 사용하므로 Codex, Claude Code, Antigravity quota를 소비하지 않습니다. `auth_required` 상태의 provider는 valid partial installation까지 실패시키지 않도록 기본 real-provider smoke에서 제외됩니다.

설치된 실제 provider CLI를 명시적으로 검증하려면:

```bash
npm run e2e:real
```

smoke harness는 설치된 provider를 감지한 뒤 read-only prompt로 initial spawn과 native-session resume을 순차 검증합니다. 지나치게 빠른 요청을 피하기 위해 기본적으로 요청 사이에 2초 간격을 둡니다.

provider를 선택하려면:

```bash
npm run e2e:real -- --providers codex,claude
```

전체 heterogeneous parent/child matrix를 실행하려면:

```bash
npm run e2e:real:matrix
```

matrix mode는 test harness에서 cross-provider parent → child 조합을 검증합니다. 실제 모델의 MCP 호출과 양방향 통신은 candidate MCP를 설정한 뒤 `npm run e2e:real:mcp -- --providers codex,antigravity`로 검증합니다. [검증 안내](docs/VALIDATION.md)를 참고하세요. 결과는 stdout에 machine-readable JSON 하나로 출력되며 disposable local state/workspace를 사용합니다. `full` access는 요청하지 않습니다.

요청 간격과 timeout은 `AGENTMUX_E2E_DELAY_MS`, `AGENTMUX_E2E_TIMEOUT_MS`로 조정할 수 있습니다.

## 라이선스

Apache-2.0
