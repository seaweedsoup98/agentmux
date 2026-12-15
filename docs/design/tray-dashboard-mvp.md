# 트레이 아이콘과 대시보드 재설계 (MVP)

작성: 2026-12-11. 이 문서는 아직 계획 단계다.

사용자가 정한 것:
- 트레이를 MVP 관점에서 확실하게 재설계한다.
- Transport 선택을 없앤다. AgentMux 전체에서 에이전트마다 하나의 transport만 쓰고, 사용자는 transport를 아예 신경 쓰지 않는다.
- PR을 어떻게 나눌지는 Claude가 정한다.

## 1. 지금 트레이에 있는 기능

**아이콘**
- 색 6가지: 확인 중, 정상, 작업 중, 주의, 오류, 연결 안 됨. 색만 다른 같은 모양이다.
- 툴팁을 보여 준다.
- 왼쪽 클릭과 오른쪽 클릭 모두 같은 메뉴를 연다.
- 풍선 알림 3가지: 로그인 필요, 작업 실패, AgentMux 새 버전.

**메뉴** (`tray/windows/TrayMenuView.cs`, `TrayModel.cs`)
1. 머리글 `AgentMux · idle / N running`
2. `⚠` 경고 줄. 설정 파일 오류, 새로고침 실패, 로그인 필요, 스냅샷 안내(최대 3개와 "+N more"), 24시간 안의 실패 작업이 나온다. 누르면 자세히 창이 열린다.
3. 사용량. 에이전트와 사용량 묶음(pool)마다 한 줄씩 나온다.
4. 실행 중인 세션. 최대 5개이고 보기만 한다.
5. `Agents ▸`
   - 에이전트마다 `▸ Disable…/Enable`
   - `Register agent…`, `Agent settings…`
6. `Update to x.y.z…` (AgentMux 새 버전이 있을 때만)
7. `Refresh`. 상태, 사용량, 모든 에이전트의 모델 목록을 다시 받는다.
8. `Start with Windows`
9. `Quit`

**대화상자**
- **Register agent**: 에이전트, Transport, 기본 모델(목록 상자), Thought level을 고른다. 에이전트를 고르는 순간 모델 목록 확인(probe)이 최대 120초 동안 돈다.
- **Agent settings**:
  - 켜기/끄기. 체크하는 즉시 저장된다.
  - 기본 모델과 수준. `Save defaults`를 눌러야 저장된다.
  - `Re-check catalog`, `Remove agent…`
  - 역할별 기본값(Role defaults). 모든 에이전트에 적용된다.
- **자세히 / 확인 창**: 복사 버튼이 있다. 확인 창은 440x165 고정 크기라 긴 문장이 잘린다.

## 2. 문제

| # | 문제 | 근거 |
|---|---|---|
| P1 | 경고가 "할 일"과 "참고"를 구분하지 않는다. 지난 일 안내 하나로도 아이콘이 노랗게 남는다. 경고 문장은 86자에서 잘려서 무엇을 하라는지 안 보인다. | `TrayModel.cs:197-205,372` |
| P2 | 한 에이전트의 정보가 세 곳에 흩어져 있다. 사용량은 메뉴, 모델은 하위 메뉴, 버전·로그인 상태는 대화상자에 있다. | |
| P3 | 사용량 줄에 내부 이름(`claude-gpt`, `primary`)이 그대로 나온다. 오래된 값과 새 값이 같은 모양으로 섞인다. 막대나 남은 시간 같은 시각 정보도 없다. | `TrayModel.cs:535-592` |
| P4 | 켜기/끄기 하나에 메뉴를 3단계 거친다. | `Agents ▸ Codex ▸ Disable…` |
| P5 | Register와 Settings가 겹친다. 기본 모델을 바꾸는 곳이 둘이고 저장 방식도 다르다. 어려운 용어(Transport, probe, catalog, valid spawn target)를 쓴다. 오류가 두 번 나온다(빨간 글자와 창). | 하위 에이전트 조사 |
| P6 | 경고를 고르는 판단이 C# 트레이에 있다. 트레이가 안내 문자열을 받아 경고로 만든다. CLI(`doctor`, `status`)와 기준이 다르다. | `TrayModel.ExtractWarnings` |
| P7 | 에이전트 CLI의 새 버전을 알려 주지 않는다. CLI가 업데이트돼도 모델 목록을 다시 받지 않는다. Codex가 0.155.1에 머물러 새 모델이 보이지 않았다. | `src/agent-upkeep.ts` |
| P8 | 컨텍스트 메뉴 하나로 대시보드를 하려다 보니 표현이 막힌다. 막대, 버튼, 줄바꿈, 색을 쓸 수 없고, 항목을 하나 누르면 메뉴 전체가 닫힌다. | WinForms `ContextMenuStrip` |
| P9 | 아이콘이 색만 다른 둥근 모양이다. 밝은 작업 표시줄과 어두운 작업 표시줄을 구분하지 않는다. | `TrayIcons.cs` |

## 3. 참고한 것

- **Microsoft 셸 지침**: 오른쪽 클릭은 일반 메뉴, 왼쪽 클릭은 "정보가 더 있는 창"이 흔한 패턴이다. 알림 영역은 알림과 상태를 보여 주는 용도로만 쓴다. ([The Taskbar](https://msdn.microsoft.com/en-us/library/bb776822), [Notification area](https://learn.microsoft.com/en-ie/Windows/Win32/uxguide/winenv-notification))
- **Tailscale 1.106 (2026-12-07)**: Windows에서 트레이 메뉴를 창 UI로 옮겼다. 이유는 "메뉴로는 설정 몇 개만 바꿀 수 있었다"는 것이다. 오른쪽 클릭 메뉴는 빠른 조작용으로 남겼다. 창은 사이드바 목록과 항목별 정보 창으로 되어 있다. ([블로그](https://tailscale.com/blog/windows-gui-features-1106))
- **CodexBar (macOS) / Win-CodexBar / costats**: Codex·Claude 사용량을 보여 주는 트레이 앱들이다.
  - 왼쪽 클릭으로 가벼운 패널을 연다.
  - 에이전트마다 카드를 두고, 기간마다 막대와 초기화까지 남은 시간을 보여 준다.
  - 장애가 있으면 해당 에이전트의 점 색과 한 줄 메시지로 알린다.
  - 오래되거나 오류인 데이터는 아이콘을 흐리게 하거나 표시를 붙인다.
  - 기본 새로고침 주기는 5분이다.
  - ([CodexBar](https://github.com/steipete/CodexBar), [Win-CodexBar](https://github.com/nesszer/Win-CodexBar), [costats](https://github.com/fmdz387/costats))
- **EarTrumpet**: WPF로 만들었다. 왼쪽 클릭 플라이아웃, 오른쪽 클릭 메뉴, 별도 설정 창의 세 갈래 구조다. 트레이 아이콘의 고DPI와 고대비 문제를 따로 고쳤다. ([EarTrumpet](https://github.com/File-New-Project/EarTrumpet))
- **Windows 아이콘 지침**: 밝은 테마와 어두운 테마에서 모두 3:1 이상의 대비가 필요하다. 테마별 아이콘을 따로 둘 수 있다. ([App icon design](https://learn.microsoft.com/windows/apps/design/iconography/app-icon-design))

## 4. 지난 제안을 다시 검토한 결과

지난 제안은 "메뉴를 정리하자"였다. 하지만 P8 때문에 메뉴 안에서만 정리하면 한계가 남는다. 참고한 앱 모두 **왼쪽 클릭 패널(보기) + 오른쪽 클릭 짧은 메뉴(조작) + 설정 창** 구조로 수렴한다. 그래서 다음처럼 바꾼다.

| 지난 제안 | 바꾼 것 | 이유 |
|---|---|---|
| 에이전트 줄 + 하위 메뉴 | 왼쪽 클릭 **대시보드 패널**에 에이전트 카드를 둔다 | 막대, 버튼, 색, 줄바꿈이 필요하다(P3, P8) |
| 메뉴에 모든 기능 | 오른쪽 클릭 메뉴는 6줄로 줄인다 | Microsoft 관례, Tailscale |
| 메뉴 줄에는 가장 적은 사용량만 | 카드에 기간별 막대와 초기화까지 남은 시간을 모두 보여 준다 | CodexBar 계열 공통 |
| 아이콘 상태 점 3가지 | 그대로 두고, 밝은/어두운 작업 표시줄 대응을 추가한다 | P9, 대비 지침 |
| "Thought level" | **Effort**로 부른다 | 0.7 결정 3번("effort로 통일")과 맞춘다 |

MVP에서 빼는 것:
- 사용 속도(pace) 표시, 사용량 그래프
- 아이콘 안 사용량 막대(에이전트가 셋이라 한 아이콘에 담기 어렵다)
- 전역 단축키, 항상 위에 뜨는 막대

## 5. 설계

### 5.1 아이콘
- **모양**: 단순한 AgentMux 마크(단색)를 쓴다. 작업 표시줄 테마(`SystemUsesLightTheme`)에 따라 흰색이나 검은색으로 바꾼다. 테마가 바뀌면 다시 그린다.
- **상태 점** (오른쪽 아래):

  | 상태 | 표시 |
  |---|---|
  | 문제 없음 | 점 없음 |
  | 작업 중 | 파란 점 |
  | 할 일 있음 | 주황 점 |
  | 확인 안 한 실패 | 빨간 점 |
  | AgentMux 연결 안 됨 | 마크를 흐리게 |

  "참고" 안내는 점을 띄우지 않는다(P1).
- 16/20/24/32px을 미리 만들어 둔다(DPI 대응).
- 툴팁 예: `AgentMux — 2 running · Codex needs sign-in`

### 5.2 왼쪽 클릭: 대시보드 패널
작업 표시줄 알림 영역 옆에 붙는 테두리 없는 창이다. 바깥을 누르거나 Esc를 누르면 닫힌다. 열 때 새로고침한다(사용량은 2분이 지났을 때만).

```
┌─────────────────────────────────────────────┐
│ AgentMux                       idle   ⟳     │
├─────────────────────────────────────────────┤
│ ⚠ Codex needs sign-in              [Sign in] │  ← 할 일만. 없으면 이 구역이 사라진다
│ ↑ Codex 0.178.0 is available       [Update]  │
├─────────────────────────────────────────────┤
│ ● Codex                GPT-6.2-Astra · high  │  ← 카드를 누르면 Agents 창의 그 에이전트
│   5h    ██████████ 100% left   resets 18:28  │
│   Week  ██████████ 100% left   resets Dec 18 │
│ ● Claude Code          Opus · high           │
│   Week  █████░░░░░  45% left   resets Dec 15 │
│                                 updated 2d ago│  ← 오래된 값은 흐리게
│ ● AGY                  Orchestrator (Neon)   │
│   Gemini      ░░░░░░░░░░  1% left  resets Dec 13 │
│   Claude/GPT  ░░░░░░░░░░  0% left  resets Dec 16 │  ← 0%는 빨간 글자
│ ○ (꺼진 에이전트는 회색 한 줄)                  │
├─────────────────────────────────────────────┤
│ Running (2)                                  │
│   Codex · fix-tray · editing files · 3m      │
├─────────────────────────────────────────────┤
│ Agents…                         v0.7.1       │
└─────────────────────────────────────────────┘
```

- **카드 점 색**: 초록(사용 가능), 주황(할 일 있음: 로그인, 업데이트 실패 등), 회색(꺼짐, 미설치).
- **사용량 묶음 이름**은 사람이 읽는 이름으로 바꾼다(`codex primary` → `5h`, `claude-gpt` → `Claude/GPT`). 바꾸는 표는 스냅샷 쪽에 둔다.
- **Running**은 최대 5개만 보여 준다. 세션 상세와 취소는 MVP에서 뺀다.

### 5.3 오른쪽 클릭: 짧은 메뉴
```
Open AgentMux
Agents…
Refresh
Update AgentMux to 0.7.2…   (있을 때만)
──────
Start with Windows   ✓
Quit
```

### 5.4 Agents 창 (Register와 Settings를 합침)
Tailscale처럼 왼쪽 목록과 오른쪽 정보 창으로 나눈다.

```
┌ Agents — AgentMux ───────────────────────────────────┐
│ ● Codex        │ Codex                     [On ◉]     │
│ ● Claude Code  │ Version  0.177.0 · latest            │
│ ○ AGY          │          (or 0.178.0 available [Update]) │
│                │ Sign-in  ready   (or required [Sign in]) │
│                │ ─────────────                        │
│                │ Default model  [GPT-6.2-Astra    ▾]  │
│                │ Effort         [high             ▾]  │
│                │ [Re-check models]          [Save]    │
│                │ ─────────────                        │
│                │ Notes: the default effort xhigh was  │  ← "참고" 안내는 여기로
│                │ cleared on Dec 8 because …           │
└──────────────────────────────────────────────────────┘
```

- 등록되지 않은 에이전트는 같은 화면을 쓰되 `[Save]` 자리에 `[Register]`가 온다. 설치되지 않았으면 설치 방법을 보여 준다.
- 모델 목록은 `[Re-check models]`를 눌렀을 때와 처음 등록할 때만 받는다. 에이전트를 고르기만 해서는 받지 않는다(P5의 120초 대기).
- 켜기/끄기만 바로 저장하고, 나머지는 `[Save]`로 저장한다. 끄기는 확인을 묻지 않는다. 다시 켜면 되기 때문이다.
- **트레이에서 빼는 것**(CLI에는 남긴다): Transport(아예 없앤다, 5.7), 역할별 기본값, 에이전트 삭제.
- 오류는 창 안에 빨간 한 줄로만 보여 준다. 자세한 내용은 `[Details]`를 눌러 본다.

### 5.5 경고 판단을 엔진으로 옮김 (`alerts[]`)
트레이 스냅샷(`src/tray-cli.ts`)이 `alerts[]`를 계산한다. 트레이는 받은 그대로 그리기만 한다. `agentmux status`와 `doctor`도 같은 목록을 쓴다(P6).

```ts
interface Alert {
  id: string;                 // 같은 경고인지 판단하고 알림을 한 번만 띄우는 데 쓴다
  level: 'action' | 'error';
  agent?: ProviderName;
  title: string;              // "Codex needs sign-in"
  detail?: string;
  action?: { label: string; kind: 'run-visible' | 'open-agents' | 'update-agentmux' | 'acknowledge'; args?: string[] };
}
```

| 상황 | level | 버튼 |
|---|---|---|
| 로그인 필요 | action | `Sign in` → `codex login` 등을 보이는 창에서 실행 |
| 등록된 에이전트가 미설치 | action | `How to install` → Agents 창 |
| 에이전트 새 버전 | action | `Update` → `codex update` / `claude update` |
| AgentMux 새 버전 | action | `Update` (지금 있는 흐름) |
| 24시간 안 작업 실패 | error | `Details` → 확인하면 빨간 점이 사라진다 |
| 트레이 설정 파일 고장, 새로고침 실패 | error | `Details` |
| 기본 effort가 지워졌다는 안내 등 | — | 경고가 아니다. Agents 창의 Notes에 보여 준다 |

### 5.6 에이전트 업데이트
- **최신 버전 확인**:
  - Codex는 `@openai/codex`, Claude는 `@anthropic-ai/claude-code`를 `npm view`로 확인하고 6시간 캐시한다. AgentMux 업데이트 확인(`src/install/update.ts`)과 같은 방식이다.
  - AGY는 공개된 확인 방법이 없다. 새 버전 알림은 띄우지 않고, Agents 창에 `[Check for update]`(`agy update`)만 둔다.
- **업데이트 실행**: 각 CLI의 자체 명령을 보이는 콘솔 창에서 실행한다(`AgentMuxCli.StartVisible`, 끝나면 창이 멈춰 결과를 보여 준다). 그 에이전트의 워커가 일하는 중이면 버튼을 막고 이유를 보여 준다. Windows는 실행 중인 파일을 잠그기 때문이다.
- **업데이트 후**: 에이전트 버전이 모델 목록을 받을 때 기록한 버전과 다르면, `ensureCurrentCatalogs`가 목록을 다시 받는다. 오늘 겪은 버그(P7)가 이것으로 고쳐진다.

### 5.7 Transport 하나로 고정 (엔진 전체)
- 에이전트마다 하나만 쓴다. 지금 기본값이자 이 PC가 실제로 쓰는 것이다.

  | 에이전트 | Transport |
  |---|---|
  | Codex | app-server |
  | Claude Code | cli |
  | AGY | acp |

- 없애는 것:
  - CLI와 MCP의 `--transport` 옵션
  - 트레이의 Transport 선택
  - 등록 정보의 `transport` 필드(읽을 때 무시하고, 다음 저장 때 지운다)
  - 문서의 transport 설명
- 쓰지 않게 되는 transport 코드도 지운다: Codex의 cli와 acp, Claude의 acp, AGY의 cli. 지우기 전에 다른 기능이 그 코드에 기대는지 확인한다. 예를 들어 setup이 설치하는 `codex-acp`, `claude-agent-acp` 패키지와 테스트가 있다.
- 사용자에게 보이는 변화: `agentmux agents`가 보여 주는 transport 열과 설명이 사라진다.

## 6. 기술 선택

- **패널 UI는 WinForms에서 직접 그린다**(추천).
  - 지금 트레이가 .NET Framework 4.8 WinForms이고 파일이 작다(수십 KB, 추가 런타임 없음). 같은 틀을 쓰면 새 의존성 없이 갈 수 있다.
  - 카드, 막대, 버튼은 직접 그린다(`OnPaint`). 글꼴은 Segoe UI이고 DPI를 반영한다.
- **다른 선택지**:
  - WPF(net48에 내장, EarTrumpet 방식)는 모양이 더 쉽게 예뻐지지만, 대화상자까지 맞추려면 다시 써야 해서 MVP 범위를 넘는다.
  - WebView2(Win-CodexBar 방식)는 런타임 의존성과 크기 때문에 쓰지 않는다.
- 플라이아웃 위치: 작업 표시줄 위치(아래/위/왼쪽/오른쪽)와 모니터 작업 영역(`Screen.WorkingArea`)을 기준으로 알림 영역 모서리에 붙인다.

## 7. PR 나누기

| 순서 | PR | 내용 |
|---|---|---|
| 1 | 엔진: 경고와 에이전트 업데이트 | `alerts[]`, 사용량 묶음 이름, 에이전트 최신 버전 확인과 업데이트 명령, 버전이 바뀌면 모델 목록 다시 받기, effort 이름(`ultra`) |
| 2 | 엔진: transport 하나로 | 5.7 |
| 3 | 트레이 UI | 아이콘, 왼쪽 클릭 패널, 오른쪽 클릭 메뉴, Agents 창, 옛 메뉴와 대화상자 삭제 |

1과 2는 서로 독립이다. 3은 1과 2 위에서 만든다. 각 PR은 CI가 통과하고 실제 트레이에서 확인한 다음 승인을 받아 병합한다.

## 8. 확인 방법

- 스냅샷 단위 테스트: 상황별 `alerts[]`, 묶음 이름, 버전이 바뀌었을 때 모델 목록 다시 받기
- 트레이: 지금의 smoke 모드로 패널과 메뉴 상태를 기록하는 테스트
- 실제 확인:
  - 이 PC의 트레이에서 밝은/어두운 테마, 100%/150% DPI, 작업 표시줄 위치를 바꿔 가며 확인한다.
  - 로그인이 필요한 상태와 업데이트가 있는 상태를 만들어 확인한다. 예: Codex 이전 버전을 쓰는 임시 PATH.
