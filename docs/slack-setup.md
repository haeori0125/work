# 슬랙 연동 설정 (`/task`)

슬랙에서 `/taskbot 할 일`로 Team Task 업무를 등록하고, 봇이 올린 메시지의 **완료** 버튼으로 체크하는 기능입니다.

## 1. 슬랙 앱 만들기 (한 번만)

1. https://api.slack.com/apps 에서 **Create New App → From a manifest**를 누릅니다.
2. 워크스페이스를 고르고, 아래 내용을 **YAML** 칸에 붙여 넣습니다.
   - 사이트 주소가 다르면 `ineedcaffeine-sunduck.vercel.app` 두 곳을 바꿔 주세요.
3. **Create**를 누르고 **Install to Workspace**를 누릅니다.
   - 워크스페이스 관리자 승인이 필요하면 승인을 요청합니다.

```yaml
display_information:
  name: Team Task
  description: 슬랙에서 Team Task 업무를 등록하고 체크해요
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: Team Task
    always_online: true
  slash_commands:
    - command: /task
      url: https://ineedcaffeine-sunduck.vercel.app/api/slack/commands
      description: Team Task에 업무 등록
      usage_hint: "할 일 | 연결 123456 | 도움말"
      should_escape: false
oauth_config:
  scopes:
    bot:
      - commands
      - chat:write
      - chat:write.public
      - im:write
      - im:history
      - app_mentions:read
      - channels:history
      - groups:history
settings:
  event_subscriptions:
    request_url: https://ineedcaffeine-sunduck.vercel.app/api/slack/events
    bot_events:
      - message.im
      - app_mention
      - message.channels
      - message.groups
  interactivity:
    is_enabled: true
    request_url: https://ineedcaffeine-sunduck.vercel.app/api/slack/interactions
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

## 2. Vercel에 키 넣기

Vercel 프로젝트 → **Settings → Environment Variables**에 아래 두 값을 넣고 다시 배포합니다.

| 이름 | 어디서 찾나 |
|---|---|
| `SLACK_SIGNING_SECRET` | 슬랙 앱 → **Basic Information → App Credentials → Signing Secret** |
| `SLACK_BOT_TOKEN` | 슬랙 앱 → **OAuth & Permissions → Bot User OAuth Token** (`xoxb-`로 시작) |
| `CRON_SECRET` | 매일 저녁 알림용. 아무 긴 글자(예: 비밀번호 생성기로 만든 32자)를 직접 정해서 넣어요 |
| `SLACK_DAILY_CHANNEL` | 아침 9시에 오늘 할 일을 올릴 채널 ID(`C`로 시작). 슬랙에서 채널 이름을 누르면 맨 아래에 있어요 |
| `GEMINI_API_KEY` (선택) | `/task` 뒤 자유로운 말을 Gemini로 알아듣기. aistudio.google.com → Get API key. 없거나 막히면 정해진 말 방식 |
| `GEMINI_MODEL` (선택) | 쓸 Gemini 모델 이름. 기본 `gemini-flash-lite-latest`(빠른 모델) |
| `SITE_URL` (선택) | 사이트 주소. 비우면 들어온 요청 주소를 씁니다 |

## 3. 사람마다 계정 연결 (한 사람당 한 번)

1. Team Task → **설정 → 슬랙 연결 → 연결 코드 받기**를 누릅니다.
2. 슬랙 아무 채널에서 `/taskbot 연결 123456`을 입력합니다. 코드는 10분 동안 쓸 수 있어요.

## 쓰는 법

- `/taskbot 할 일`: 등록 창이 열려요. 담당자, 날짜 업무 또는 기간 업무(마감일)를 고르고 **등록**을 누르면 돼요.
  - **관리자**가 등록하면 바로 업무가 되고, 그 채널에 봇이 메시지를 올려요. 메시지에는 **완료**와 **열기** 버튼이 있어요.
  - **멤버**가 등록하면 사이트와 같게 **업무 요청**(관리자 승인 대기)이 돼요.
- 일을 나눠 맡길 때는 등록 창 아래 **+ 파트 추가**를 눌러 파트 이름과 담당을 정해요(최대 10개). 메시지에 파트 목록이 같이 보이고, 파트를 체크할 때마다 ✅가 붙어요.
- 메시지의 **완료**를 누르면 Team Task에서도 체크돼요. **되돌리기**로 취소할 수 있어요.
- Team Task 화면에서 체크하거나 되돌려도 슬랙 메시지가 같이 바뀌어요.
- 파트가 있는 업무는 슬랙에서 체크하지 않고 **열기**로 Team Task에서 파트마다 체크해요.
- `/taskbot 수정`: 고칠 업무를 고르면 그 내용으로 채워진 수정 창이 열려요. `/taskbot 수정 단어`로 찾을 수 있고, 하나만 찾아지면 바로 수정 창이 열려요. 관리자는 바로 고쳐지고, 멤버는 수정 요청이 돼요. 반복 업무는 Team Task에서 고쳐요.
- `/taskbot 도움말`, `/taskbot 해제`(연결 끊기)도 있어요.

## 알림

- **담당 멘션**: 채널 메시지의 담당자는 `@멘션`이라 슬랙 알림이 가요.
- **새로 맡으면 DM**: Team Task 사이트에서 업무를 만들거나 고쳐서 새로 담당(파트 담당 포함)이 되면 봇이 DM을 보내요. 배정한 본인은 빼요.
- **매일 아침 9시**: `SLACK_DAILY_CHANNEL` 채널에 오늘 팀 전체 할 일과 **지난 업무**(아직 안 끝낸 것)를 올려요. 담당은 @멘션, 오늘 마감인 기간 업무는 *(마감)*, 지난 업무는 날짜를 붙여요. 둘 다 없으면 안 올려요. 비공개 채널이면 `/invite @Team Task`로 봇을 먼저 초대해요.
- **매일 저녁 6시**: 아직 안 끝낸 업무(오늘 할 일 · 지난 업무)를 사람마다 DM으로 보내요. 남은 게 없으면 안 보내요.
  - Vercel 무료 요금제의 예약 실행은 정해진 시간대 안에서 조금 늦게 돌 수 있어요(6시~7시 사이).
  - 시간은 `vercel.json`의 `crons`에서 바꿔요(세계 표준시 기준: 아침 9시 = `0 0 * * *`, 저녁 6시 = `0 9 * * *`).
- 알림은 슬랙 연결을 한 사람에게만 가요.
- 비공개 채널이라면 `/invite @Team Task`로 봇을 초대해 주세요. 초대하지 않으면 메시지가 봇과의 개인 대화로 와요.
- 슬랙 명령어는 스레드 안에서는 쓸 수 없어요(슬랙 제한).

## 봇 DM으로 물어보기

봇과의 개인 대화(DM)에 정해진 말을 쓰면 답해요. AI가 아니라 키워드로 알아들어서 무료예요.

| 이렇게 쓰면 | 답 |
|---|---|
| `내 업무`, `남은 거 뭐 있어?`, `할 일 알려줘` | 내가 아직 안 끝낸 업무 (완료 버튼 포함) |
| `오늘`, `내일`, `모레` | 그날 팀 전체 할 일 |
| `검수 완료`, `검수 끝났어`, `완료 검수` | 이름에 '검수'가 들어간 남은 업무를 완료로 (여러 개면 골라 누르기, 되돌리기 버튼 있음) |
| `연결 123456` / `해제` | 계정 연결 / 끊기 |
| 그 밖의 말 | 할 수 있는 말 안내 |

**이미 만든 앱에 켜는 법** (api.slack.com/apps → Team Task)
1. **Event Subscriptions** → **Enable Events** 켜기 → Request URL에 `https://ineedcaffeine-sunduck.vercel.app/api/slack/events` 넣기 (Verified ✔가 떠야 해요)
2. 같은 화면 **Subscribe to bot events** → **Add Bot User Event** → `message.im` 추가 → **Save Changes**
3. **App Home** → **Show Tabs**의 **Messages Tab** 켜고, **Allow users to send Slash commands and messages from the messages tab** 체크
4. 위쪽에 뜨는 **reinstall your app**(다시 설치)를 눌러 권한(`im:history`)을 승인



## /taskbot 로 물어볼 수 있는 말 (추가)
| 이렇게 쓰면 | 답 |
|---|---|
| `이번 주 할 일`, `다음 주 할 일`, `지난주` | 그 주의 날짜별 할 일 + 기간 업무 |
| `금요일 할 일`, `다음 주 월요일`, `12/26` | 그날 할 일 |
| `민지 할 일`, `김승하 남은 거` | 그 사람이 아직 안 끝낸 업무 |
| `밀린 업무`, `마감 임박` | 날짜 지난 업무 / 7일 안 마감 기간 업무 |
| `이번 주 출근`, `내 출근`, `다음 주 민지 출근`, `이번 주 강의` | 현장 강의 출근 일정 (출근 = 현장 강의 출근) |
| `검수 시작`, `검수 취소` | 진행 중으로 / 할 일로 되돌리기 |
| `목요일 강남 민지 대신 승하`, `이번 주 출근 나 빼 줘`, `목요일 대치 나 추가` | 바꿀 내용을 보여 주고 [바꾸기]를 누르면 반영. 멤버는 자기 출근이 걸린 것만 |

앞에 `내`를 붙이면(`내 금요일 할 일`, `이번 주 내 업무`) 내 것만 보여요.


## 스레드에서 @Team Task 로 이어 말하기
슬랙은 스레드 안에서 `/` 명령어를 막아 둬서, 스레드에서는 `@Team Task 다음 주는?` 처럼 봇을 불러요. `/task` 와 같은 말을 알아듣고 그 스레드에 답해요(등록·수정·삭제 창은 채널의 `/task` 로만 열려요. 등록은 [등록 창 열기] 버튼으로 이어져요).

켜는 법 (api.slack.com/apps → Team Task)
1. **Event Subscriptions** → **Enable Events** 켜기 → **Request URL** 에 `https://ineedcaffeine-sunduck.vercel.app/api/slack/events` → **Verified ✔** 확인
2. 같은 화면 **Subscribe to bot events** → **Add Bot User Event** → `app_mention` 추가 → **Save Changes**
3. 위쪽에 뜨는 **reinstall your app** 을 눌러 권한(`app_mentions:read`)을 승인

멘션 목록에 taskbot 이 두 줄(앱 · 봇)로 보이는데, '앱' 쪽으로 부르면 슬랙이 멘션 알림(app_mention)을 보내지 않아요.
그래서 봇이 들어간 채널의 글(`message.channels`, `message.groups`)도 받아서, 앱 쪽으로 부른 글도 알아듣게 했어요(봇은 자기를 부른 글에만 답하고 다른 글은 무시해요).
