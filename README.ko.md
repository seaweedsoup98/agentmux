# agentmux

[English](README.md) | **한국어**

**Codex, Claude Code, Antigravity를 서로의 subagent로 사용하세요. 익숙한 coding-agent UI를 그대로 유지하면서 가능합니다.**

[![npm](https://img.shields.io/npm/v/%40jiho.ko%2Fagentmux?label=npm)](https://www.npmjs.com/package/@jiho.ko/agentmux)
[![CI](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml/badge.svg)](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

AgentMux는 Codex, Claude Code, Antigravity(AGY)를 위한 로컬 MCP server입니다. 지금 작업하는 앱인 host가 계속 주도권을 갖고, 같은 컴퓨터에 설치된 다른 provider의 worker에게 일을 맡긴 뒤 자기 일을 계속하다가 같은 대화에서 결과를 받습니다. 각 worker는 자기 native session을 유지하므로 후속 요청은 이전 대화에 이어집니다.

예를 들어 Codex에서:

```text
나:     AGY한테 src/auth.ts 리뷰 맡기고, 그동안 테스트를 써 줘.

Codex:  AGY 리뷰어를 시작했습니다(read-only). 그동안 테스트를 쓰겠습니다.
        ...
Codex:  AGY 리뷰가 도착했습니다. refresh()에서 두 가지를 지적했네요.
        둘 다 고친 뒤 테스트를 돌리겠습니다.
```

## 열어 둔 세션끼리 대화하기

Worker를 새로 만들지 않고, 내가 직접 연 세션끼리 메시지를 주고받을 수도 있습니다. 예를 들어 API는 Codex, backend는 Claude Code, frontend는 AGY가 맡습니다. 먼저 [설치](#설치)를 마치고, 세 세션이 같은 AgentMux state(기본값 `~/.agentmux`)를 쓰게 합니다.

**1. 각 세션을 등록합니다.** 세션마다 "이 세션을 backend로 등록하고 메시지를 기다려"처럼 말하면 host가 다음 tool을 호출합니다.

```text
Codex:        session_register(name="api", provider="codex")
Claude Code:  session_register(name="backend", provider="claude")
AGY:          session_register(name="frontend", provider="antigravity")
```

**2. Claude Code와 AGY는 수신 대기를 켭니다.** 등록 응답의 `wait_command`를 백그라운드로 실행합니다. 이 명령은 메시지 한 묶음을 받거나 최대 2시간이 지나면 끝납니다. 협업하는 동안에는 알림을 받거나 시간이 초과될 때마다 다시 실행해야 합니다.

**3. `list`로 상대를 확인합니다.** 세션의 이름, ID와 `receiver`가 보입니다.

| `receiver` | 의미 |
| --- | --- |
| `codex` | Codex thread로 전달 |
| `listening` | 백그라운드 대기 중 |
| `inbox` | 자동 수신 없음. 그 세션에서 `inbox`를 직접 호출해야 함 |
| `offline` | 연결이 끊김 |

**4. 이름이나 ID로 메시지를 보냅니다.**

```text
api → backend:
message_send(to_agent_id="backend", message="POST /orders 스펙: 요청 {item_id, qty}, 응답 201 {order_id}. 이대로 구현해 줘.")

backend → frontend:
message_send(to_agent_id="frontend", message="POST /orders 구현 완료. 201이면 order_id로 주문 화면을 연결해 줘.")

frontend → backend:
message_send(to_agent_id="backend", message="연결했어. 재고 부족일 때의 오류 응답도 알려 줘.")
```

등록하지 않은 기존 대화에는 밖에서 연결할 수 없습니다. 그 대화 안에서 직접 `session_register`를 호출해야 합니다. [자세히](docs/reference.md#independently-opened-native-hosts)(영문)

## 빠른 시작

**요구사항:** Node.js 20+와 지원하는 provider CLI 중 하나 이상(`codex`, `claude`, `agy`)이 설치되어 있어야 합니다.

아래 명령은 PowerShell 기준이며 macOS와 Linux shell에도 그대로 붙여 넣을 수 있습니다. 패키지 이름의 따옴표는 일부러 넣은 것입니다.

### 설치

```powershell
npm install -g "@jiho.ko/agentmux"
agentmux setup
```

Setup은 가지고 있는 host에 AgentMux를 등록하고, 설치된 provider를 worker로 등록한 뒤 provider별 준비 상태(등록 여부, 기본 모델과 level이 맞는지, 로그인, quota 추적)를 보여 줍니다. 그다음 Codex, Claude Code, Antigravity를 완전히 종료했다가 다시 열고 *"Claude Code한테 이 diff 리뷰 맡겨"* 라고 말합니다.

### 업그레이드

```powershell
npm install -g "@jiho.ko/agentmux@latest"
agentmux setup
```

Setup은 오래된 것만 고치고, 이전 버전의 broker가 쉬고 있으면 종료합니다. 그다음 host를 완전히 종료했다가 다시 엽니다.

전역 설치에서는 `agentmux update`가 이 둘을 한 번에 합니다. 최신 버전을 설치하고, 그 버전의 `setup --refresh`로 이미 설치된 것만 업데이트합니다(`agentmux update --check`는 확인만 합니다).

### 제거

```powershell
agentmux uninstall
npm uninstall -g "@jiho.ko/agentmux"
```

패키지가 이미 지워졌다면: `npx -y "@jiho.ko/agentmux@latest" uninstall`.

`agentmux status`는 설치된 항목, broker, 아직 다시 시작해야 할 host를 보여 줍니다. Setup은 provider CLI를 설치하거나, 로그인하거나, 결제 방식을 바꾸거나, credential을 저장하지 않습니다. Worker는 기본적으로 CLI에 이미 로그인된 계정을 씁니다. 로그인을 추가하는 것은 [계정 관리](#계정-관리)에서 직접 실행할 때뿐입니다.

제거할 때는 `agentmux uninstall`을 먼저 실행한 뒤 `npm uninstall -g '@jiho.ko/agentmux'`를 실행합니다([자세히](docs/install.md#uninstall), 영문).

<details>
<summary>Setup 옵션과 주의사항</summary>

- 묻지 않고 host 지정: `agentmux setup --hosts codex,claude,antigravity`. 바뀔 내용만 보려면 `--dry-run`, provider 등록을 건너뛰려면 `--no-agents`.
- Setup은 Claude quota 수집과 Windows tray도 제안합니다(둘 다 전역 설치에서만 설치하며, `--yes`는 tray를 설치합니다). 내 설정(Claude Code statusline, Windows 시작 시 tray 실행)은 "예"라고 답하거나 `--claude-statusline`, `--tray`, `--tray-autostart`를 줄 때만 바꿉니다.
- 전역 설치 없이: `npx -y "@jiho.ko/agentmux@latest" setup`.
- 기존 AgentMux plugin이 켜져 있는 host는 항목을 하나 더 만들지 않고 그 plugin을 갱신합니다. 그래서 tool이 두 번 등록되지 않습니다. Native plugin은 선택 사항이며, Windows에서는 이 direct setup을 권장합니다.
- 각 host의 승인 UI에서 필요한 AgentMux tool만 허용하세요.
- 시작 프로그램이 필요 없습니다. MCP server는 host와 함께 시작되고, 작은 broker는 필요할 때 시작해 할 일이 없으면 종료됩니다. 중단된 작업을 자동으로 다시 실행하지는 않습니다.

자세한 내용은 [docs/install.md](docs/install.md)(영문)에 있습니다.

</details>

## 이런 일을 할 수 있습니다

### 다른 provider에게 두 번째 의견 듣기

```text
이 pull request를 Codex reviewer 한 명과 Antigravity reviewer 한 명에게 맡겨.
서로 독립적으로 검토하게 한 뒤 결과를 비교해.
```

### 한 provider가 만들고 다른 provider가 리뷰하기

```text
Claude Code에게 isolated worktree에서 구현을 맡겨.
여기에 적용하기 전에 Codex가 그 diff를 리뷰하게 해.
```

동시에 파일을 고치는 worker는 각자 Git worktree를 받습니다. host가 적용하기 전에는 내 workspace에 아무것도 들어오지 않습니다.

### 오래 걸리는 일을 맡기고 하던 일 계속하기

```text
AGY한테 테스트 스위트를 프로파일링해서 느린 곳을 알려 달라고 해.
그동안 너는 parser 작업을 계속해.
```

일을 맡기면 바로 반환됩니다. Claude Code와 AGY는 백그라운드 명령이 끝나면 깨어나고, Codex는 `wait`로 결과를 받습니다. host를 닫아도 job은 계속 실행되며, 나중에 job ID로 결과를 받을 수 있습니다.

### 이어서 맡기거나 중단된 작업 복구하기

같은 worker에게 "아까 리뷰한 worker에게 수정본도 봐 달라고 해"라고 하면 `send`가 같은 native 대화를 이어 갑니다. 중단된 작업은 자동으로 다시 실행하지 않으며 `recover`로 방법을 고릅니다.

- `retry`: 시작되지 않은 것이 확인된 작업을 다시 실행
- `resume`: 남은 일을 적어 원래 native 세션에서 계속
- `handoff`: 지정한 다른 provider의 새 세션으로 넘김

이미 시작된 작업은 변경된 내용을 먼저 확인한 뒤 `effects_checked=true`로 복구합니다. [복구 가이드](docs/operations.md#provider-compatibility-and-recovery)(영문)를 참고하세요.

## Host와 worker

|  | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| 유지하는 native session | `thread_id` | `session_id` | `conversation_id` |
| 맡긴 작업의 결과를 받는 방법 | `wait(job_ids=[...])` | 백그라운드 `agentmux wait` 명령 | 백그라운드 `agentmux wait` 명령 |

Codex가 맡긴 작업의 결과와 worker의 질문을 받는 경로는 `wait`뿐입니다. 모든 job이 끝날 때까지 남은 job ID로 다시 호출합니다. 그 밖의 MCP client도 같습니다. [등록한 세션끼리 주고받는 메시지](#열어-둔-세션끼리-대화하기)는 이와 별개로 Codex thread에 직접 전달될 수 있습니다.

Claude Code에서 백그라운드 wait를 한 번에 승인하려면 허용 규칙 `Bash(agentmux wait:*)`를 추가하세요. PATH의 `agentmux`가 MCP 서버와 같은 설치이면 명령이 `agentmux wait`로 시작합니다. 기본값으로 worker는 다른 worker를 만들 수 없으며, 필요하면 `agentmux agents worker-spawn on`으로 켤 수 있습니다.

**모델.** "opus", "codex 6 luna high", "gemini 4 neon"처럼 대충 말해도 됩니다. Setup이 각 provider를 기본 모델과 그 모델이 지원하는 thought level로 등록합니다. Codex와 Antigravity는 native protocol(app-server, ACP)로 실행되어 turn 사이에 process가 유지됩니다. 기본 모델과 effort는 tray의 **Agents**나 CLI에서 바꿉니다. Worker 역할(role)별 기본 effort도 정할 수 있습니다.

```bash
agentmux agents set-default codex --model "6 luna" --effort medium
agentmux agents role-default reviewer --effort high
```

모르는 이름이거나 여러 모델에 해당하거나, 모델이 지원하지 않는 level이면 아무것도 시작하기 전에 다시 묻습니다. Claude Code는 매 턴 CLI에서 같은 세션을 이어갑니다. 등록 파일이 없어도 Codex는 app-server, AGY는 ACP를 사용합니다. `agentmux agents check`로 모든 provider가 준비됐는지 확인할 수 있습니다. [docs/reference.md](docs/reference.md#agents-and-models)(영문)를 참고하세요.

### AGY Orchestrator

계획과 실행에 서로 다른 모델을 쓸 수 있습니다. Windows tray에서:

1. tray 패널에서 **AGY**를 누르고 모델로 **Orchestrator**를 고릅니다.
2. **Planner**는 Gemini 4 Carbon, effort Low로 지정합니다.
3. **Executor**는 Gemini 4 Neon, effort Medium으로 지정합니다.
4. **Save**를 누릅니다. 이후 새 세션에 적용됩니다.

![AGY Planner와 Executor 설정](docs/images/tray-orchestrator.png)

역할을 직접 지정한 worker는 로컬 stream-json 모드로 실행되며 conversation ID로 같은 대화를 이어 갑니다. 작업 중에 보낸 메시지는 다음 turn에 처리됩니다. 그 밖의 AGY worker는 계속 ACP를 씁니다. CLI 설정은 [reference](docs/reference.md#registered-agents)(영문)에 있습니다.

### 메시지를 받는 AGY CLI 세션

프로젝트 폴더에서 `agentmux agy-host reviewer`를 실행하면 메시지를 자동으로 받는 새 read-only AGY 세션이 열립니다. 다른 host는 `reviewer`에게 `message_send`로 보내면 됩니다. 설치된 `agentmux-readonly` profile이 필요하며, 이미 열린 AGY 화면에는 연결하지 않습니다. [자세히](docs/reference.md#how-results-arrive)(영문)

## 동작 구조

```text
   Codex / Claude Code / Antigravity      <- host: 지금 쓰는 앱
                   |
                   |  MCP, tool 13개
                   v
               agentmux
                   |
       local broker + state (~/.agentmux)
        /          |             \
     Codex     Claude Code    Antigravity  <- worker, 각자 native session 유지
```

- MCP server는 host와 함께 시작됩니다. 작은 local broker가 job을 맡으므로 host를 닫아도 작업이 계속되고, 할 일이 없으면 종료됩니다.
- Host용 tool은 13개, 정의는 약 2k 토큰이고 응답은 짧은 JSON입니다.
- Worker에게 보내는 후속 요청은 같은 native 대화를 이어 갑니다.
- 기본값으로 worker에는 `message_send`와 `inbox`만 열립니다. `agentmux agents worker-spawn on`을 켜면 최대 2단계까지 자기 worker를 만들 수 있으며, 부모보다 높은 access로 실행되지 않습니다.
- Job, 메시지, 결과는 로컬 state 폴더에 저장됩니다. 로그인 정보는 [계정을 직접 추가할 때](#계정-관리)만 저장됩니다.

## Access와 안전

| `access` | Worker가 할 수 있는 일 |
| --- | --- |
| `read-only` | workspace 읽기와 검색, AgentMux 호출 (Claude와 Antigravity는 명령을 실행할 수 없어 `git`도 불가) |
| `workspace-write` (기본값) | workspace 안의 수정까지. 명령 실행은 각 provider의 규칙을 따름 |
| `full` | 모든 작업, 묻지 않음 |

`read-only` Claude worker는 파일을 읽고 검색할 수 있지만 명령을 실행할 수 없어 `git`도 쓸 수 없습니다. Claude worker는 사용자의 Claude 권한 허용(allow) 규칙을 따릅니다. Windows에서는 Claude와 Codex worker 모두 OS sandbox가 없습니다.

**Worker는 승인을 기다리지 않습니다.** 각 provider는 level에 맞춰 묻지 않는 자체 모드로 실행됩니다. 그래도 물으면 AgentMux가 위 규칙대로 바로 답합니다. `full`보다 낮으면 workspace 밖 작업, sandbox 탈출, 다른 MCP server의 tool은 거부되고, 거부 내역은 job의 warnings에 남습니다. Worker 승인 때문에 누구에게도 묻지 않습니다.

동시에 파일을 고치는 worker는 Git worktree로 분리되고, host가 diff를 확인한 뒤 명시적으로 적용합니다. Access level은 작업 조율을 위한 경계이지 OS 수준 sandbox가 아닙니다. 자세한 내용은 [docs/access.md](docs/access.md)(영문)에 있습니다.

## Windows tray

`agentmux tray install`로 설치한 아이콘을 왼쪽 클릭하면 남은 사용량, 경고, 실행 중인 작업이 보입니다. 에이전트를 누르면 AgentMux 창이 열립니다. **Agents** 탭에서는 사용량, 기본 모델과 Effort, 로그인을 한 화면에서 보고 바꾸고, **Jobs** 탭에서는 최근 작업과 결과를 봅니다. 새로고침과 자동 시작 설정은 오른쪽 클릭 메뉴에 있습니다. [운영 가이드](docs/operations.md#windows-tray)(영문)를 참고하세요.

새 AgentMux가 나오면 메뉴에 **Update to x.y.z**가 나타납니다. 확인하면 콘솔 창에서 `agentmux update --yes`가 실행되고, 그 setup이 tray를 다시 시작합니다.

### 계정 관리

Windows tray에서 provider를 누르면 저장된 로그인과 각각의 남은 사용량이 보입니다.

- **Add login**: 로그인을 저장합니다. 필요하면 브라우저에서 인증합니다.
- **Use**: 저장된 로그인으로 바꿉니다. 언제든 바꿀 수 있습니다. 실행 중인 turn은 원래 로그인으로 끝나고, worker는 다음 turn부터 새 로그인으로 대화를 이어 갑니다.
- **Remove**: 사용 중이 아닌 로그인을 지웁니다. 각 에이전트의 원래 로그인(Codex 앱, Claude Code, AGY Windows)은 지울 수 없습니다.

![예시 계정으로 본 tray 창의 Claude Code 화면](docs/images/tray-accounts.png)

| Provider | 추가한 로그인의 저장 위치 | 대화 이어가기와 제약 |
| --- | --- | --- |
| Codex | `~/.agentmux/codex-logins`의 계정별 폴더에 Codex 자체 로그인으로 저장(암호화됨) | 계정마다 처음 한 번 브라우저로 로그인. 언제든 전환할 수 있고, Codex 앱 로그인(`default`)을 포함한 모든 계정이 같은 thread를 이어 감. 목록에 모든 계정의 현재 사용량이 보임. Codex 앱과 터미널의 codex는 원래 로그인 그대로 |
| Claude Code | `~/.agentmux/claude-logins`의 계정별 폴더에 Claude Code 자체 로그인으로 저장 | 계정마다 처음 한 번 브라우저로 로그인. 언제든 전환할 수 있고, AgentMux의 Claude worker는 다음 turn부터 새 로그인으로 같은 대화를 이어 감. 목록에 모든 계정의 현재 사용량과 로그인 만료일이 보임. Claude Code 로그인(`default`)과 터미널의 claude는 그대로 |
| AGY | `~/.agentmux/agy-logins`의 계정별 폴더에 AGY 자체 로그인으로 저장 | 계정마다 처음 한 번 브라우저로 로그인. 개수 제한 없이 추가하고 언제든 전환할 수 있으며, 대화 기록은 공유됨. AgentMux 밖의 AGY는 Windows 로그인을 유지 |

CLI로도 할 수 있습니다. `agy`, `claude`, `codex`를 쓸 수 있으며, ID는 `saved`에서 확인합니다.

```powershell
agentmux accounts saved codex
agentmux accounts enroll codex work
agentmux accounts switch codex work
agentmux accounts remove codex old "inactive@example.com"
agentmux usage --all
```

`usage --all`은 지원하는 계정의 사용량을 새로 확인해 보여 줍니다. 확인할 수 없는 값은 unknown으로 남습니다.

`accounts use`는 다른 기능입니다. `accounts add`로 만든 **격리 profile**(Codex, Claude Code) 중 새 worker가 쓸 기본값을 고릅니다. 격리 profile은 대화 기록과 설정을 공유하지 않으며, 기존 worker는 원래 profile을 유지합니다. 자세한 내용은 [계정 가이드](docs/design/account-profiles.md)(영문)에 있습니다.

## 문제 해결

- **Host에 AgentMux tool이 보이지 않을 때.** Host를 완전히 종료했다가(창만 닫지 말고 process까지) 다시 연 뒤 `agentmux status`를 실행하세요. 설치된 항목과 아직 다시 시작해야 할 host를 보여 줍니다. `agentmux doctor`는 provider CLI와 broker 상태도 확인합니다.
- **업그레이드 뒤에도 이전 broker가 실행 중일 때.** `agentmux setup`을 다시 실행하세요. 이전 AgentMux의 broker가 쉬고 있으면 종료하며, 작업 중인 broker는 건드리지 않습니다.
- **Codex에 결과가 오지 않을 때.** 맡긴 작업은 끝나지 않은 job ID로 `wait`를 다시 호출하세요. 시간이 초과되어도 작업은 취소되지 않습니다.
- **등록한 세션에 메시지가 오지 않을 때.** `list`에서 `receiver`를 확인하세요. Claude Code와 AGY는 `wait_command`를 다시 실행하고, `inbox`로 표시되면 그 세션에서 `inbox`를 호출하세요.
- **Worker가 멈췄을 때.** `agentmux cancel <id>`는 현재 turn을 멈춥니다. Worker는 남아 있으므로 후속 요청을 보낼 수 있습니다.
- **Setup이 "login needed"라고 할 때.** Setup은 그 provider도 설정하지만, worker를 쓰려면 provider의 CLI로 로그인해야 합니다.

## AgentMux가 아닌 것

- 별도의 multi-agent UI가 아닙니다. 지금 쓰는 host가 계속 주도합니다.
- 자동 merge 도구가 아닙니다. 분리된 변경은 host가 적용할 때만 workspace에 들어옵니다.
- Workflow DSL이 아닙니다. 중첩 worker, `send`, 메시지로 충분합니다.

## 문서 (영문)

- [Install](docs/install.md): 설치 방법, native plugin, 백그라운드 wait 승인, 로컬 checkout
- [Reference](docs/reference.md): tool, 결과 전달, 모델, 메시지, CLI, 환경 변수
- [Access and safety](docs/access.md): provider별 access mode, worker 권한, worktree
- [Operations](docs/operations.md): doctor, 복구, 한도, 업그레이드, tray, 실제 provider 검증
- [Changelog](CHANGELOG.md)

AgentMux는 early alpha이며, 명령은 앞으로 바뀔 수 있습니다.

## 개발

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux && npm install
npm run check
```

Branch, 테스트, 릴리스 규칙은 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)에 있습니다.

## 라이선스

Apache-2.0
