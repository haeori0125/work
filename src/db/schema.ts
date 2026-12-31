import {
  boolean, index, integer, pgTable, primaryKey, serial, text, timestamp, unique,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['member', 'admin'] }).notNull().default('member'),
  status: text('status', { enum: ['pending', 'active', 'disabled'] }).notNull().default('pending'),
  /** 연결된 슬랙 계정(U로 시작하는 id). /taskbot 를 쓴 사람이 누구인지 찾는다 */
  slackUserId: text('slack_user_id').unique(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** 슬랙 연결용 일회용 코드: 설정에서 받아 슬랙에 `/taskbot 연결 코드` 로 입력 */
export const slackLinkCodes = pgTable('slack_link_codes', {
  code: text('code').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: ts('expires_at').notNull(),
});

/** 봇이 올린 정기 글의 위치(예: 아침 9시 목록). 사이트에서 완료하면 이 글을 다시 그린다 */
export const slackPosts = pgTable('slack_posts', {
  key: text('key').primaryKey(),
  channel: text('channel').notNull(),
  ts: text('ts').notNull(),
  day: text('day').notNull(),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: ts('expires_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const loginEvents = pgTable('login_events', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  at: ts('at').notNull(),
});

export const loginFailures = pgTable('login_failures', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  at: ts('at').notNull(),
});



export const tasks = pgTable('tasks', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description'),
  kind: text('kind', { enum: ['dated', 'weekly'] }).notNull(),
  repeat: text('repeat', { enum: ['none', 'daily', 'weekdays', 'weekly_days', 'weekly'] }).notNull(),
  weekdays: integer('weekdays').array().notNull().default([]),
  startDate: text('start_date').notNull(),
  endDate: text('end_date'),
  /** 한 번만 하는 주간 업무의 정확한 마감일 (YYYY-MM-DD) */
  dueDate: text('due_date'),
  /** 슬랙에서 만든 업무: 봇이 올린 메시지(완료하면 그 메시지를 고친다) */
  slackChannel: text('slack_channel'),
  slackTs: text('slack_ts'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  createdAt: ts('created_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
});

export const taskAssignees = pgTable('task_assignees', {
  taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.taskId, t.userId] })]);

const statusEnum = ['todo', 'doing', 'done'] as const;

export const taskStatus = pgTable('task_status', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  occurrenceKey: text('occurrence_key').notNull(),
  status: text('status', { enum: statusEnum }).notNull(),
  updatedBy: integer('updated_by').notNull().references(() => users.id),
  updatedAt: ts('updated_at').notNull(),
}, (t) => [unique().on(t.taskId, t.occurrenceKey)]);

export const taskParts = pgTable('task_parts', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  assigneeId: integer('assignee_id').references(() => users.id, { onDelete: 'set null' }),
  sort: integer('sort').notNull().default(0),
});

export const partStatus = pgTable('part_status', {
  id: serial('id').primaryKey(),
  partId: integer('part_id').notNull().references(() => taskParts.id, { onDelete: 'cascade' }),
  occurrenceKey: text('occurrence_key').notNull(),
  status: text('status', { enum: statusEnum }).notNull(),
  updatedBy: integer('updated_by').notNull().references(() => users.id),
  updatedAt: ts('updated_at').notNull(),
}, (t) => [unique().on(t.partId, t.occurrenceKey)]);

export const taskStatusHistory = pgTable('task_status_history', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  occurrenceKey: text('occurrence_key').notNull(),
  fromStatus: text('from_status', { enum: statusEnum }).notNull(),
  toStatus: text('to_status', { enum: statusEnum }).notNull(),
  changedBy: integer('changed_by').notNull().references(() => users.id),
  at: ts('at').notNull(),
});

export const taskComments = pgTable('task_comments', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  occurrenceKey: text('occurrence_key').notNull(),
  authorId: integer('author_id').notNull().references(() => users.id),
  body: text('body').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

export const boardPosts = pgTable('board_posts', {
  id: serial('id').primaryKey(),
  date: text('date').notNull(),
  authorId: integer('author_id').notNull().references(() => users.id),
  body: text('body').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});


export const workSegments = pgTable('work_segments', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  date: text('date').notNull(),
  clockIn: ts('clock_in').notNull(),
  clockOut: ts('clock_out'),
}, (t) => [index('work_segments_user_date').on(t.userId, t.date)]);

export const segmentEdits = pgTable('segment_edits', {
  id: serial('id').primaryKey(),
  segmentId: integer('segment_id').notNull().references(() => workSegments.id, { onDelete: 'cascade' }),
  editedBy: integer('edited_by').notNull().references(() => users.id),
  at: ts('at').notNull(),
  oldClockIn: ts('old_clock_in').notNull(),
  oldClockOut: ts('old_clock_out'),
});

export const notes = pgTable('notes', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  body: text('body').notNull().default(''),
  pinned: boolean('pinned').notNull().default(false),
  /** 공유(읽기 전용). 받는 사람은 note_shares, 없으면 모두 */
  shared: boolean('shared').notNull().default(false),
  sharedAt: ts('shared_at'),
  /** 받는 사람도 같이 고칠 수 있음 */
  sharedEdit: boolean('shared_edit').notNull().default(false),
  /** 저장할 때마다 1씩. 동시에 고친 글을 합칠 때 기준 */
  version: integer('version').notNull().default(0),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
}, (t) => [index('notes_user').on(t.userId)]);

/** 메모를 받을 사람. 공유한 메모에 줄이 없으면 모두에게 공유 */
export const noteShares = pgTable('note_shares', {
  noteId: integer('note_id').notNull().references(() => notes.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.noteId, t.userId] }), index('note_shares_user').on(t.userId)]);

/** 지금 메모를 보고 있는 사람과 커서가 있는 줄(몇 초마다 갱신, 오래된 건 무시) */
export const notePresence = pgTable('note_presence', {
  noteId: integer('note_id').notNull().references(() => notes.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  line: integer('line'),
  at: ts('at').notNull(),
}, (t) => [primaryKey({ columns: [t.noteId, t.userId] })]);

export const userPrefs = pgTable('user_prefs', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  themeH: integer('theme_h').notNull().default(232),
  themeS: integer('theme_s').notNull().default(55),
  themeL: integer('theme_l').notNull().default(76),
  themeHex: text('theme_hex'),
  weekStart: text('week_start', { enum: ['mon', 'sun'] }).notNull().default('mon'),
  doingHex: text('doing_hex'),
  doneHex: text('done_hex'),
  avatar: text('avatar'),
  /** 위클리 담당 필터 (이름 목록 JSON), 없으면 전체 */
  weekFilter: text('week_filter'),
  /** 관리자 출퇴근 기록 멤버 필터 (이름 목록 JSON), 없으면 전체 */
  attendanceFilter: text('attendance_filter'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** 멤버가 올린 업무 추가 요청. 관리자가 승인하면 업무가 만들어지고 taskId가 채워진다 */
export const taskRequests = pgTable('task_requests', {
  id: serial('id').primaryKey(),
  requesterId: integer('requester_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  /** 원하는 날짜 (YYYY-MM-DD), 없으면 null */
  wantedDate: text('wanted_date'),
  /** 요청한 업무 설정 전체(TaskInput JSON). 관리자 승인 폼에 그대로 채워진다 */
  spec: text('spec'),
  status: text('status', { enum: ['pending', 'approved', 'rejected'] }).notNull().default('pending'),
  createdAt: ts('created_at').notNull(),
  decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: ts('decided_at'),
  taskId: integer('task_id').references(() => tasks.id, { onDelete: 'set null' }),
  /** 이미 있는 업무를 고쳐 달라는 요청이면 그 업무 */
  editOf: integer('edit_of').references(() => tasks.id, { onDelete: 'cascade' }),
}, (t) => [index('task_requests_status').on(t.status), index('task_requests_requester').on(t.requesterId)]);

/**
 * 현장 강의: 지점명 · 요일 · 시간대 · 기간(시작일~종료일). 기간 안에서 매주 그 요일에 열린다.
 * weekday 0=월 … 6=일, slot 'pm'(13:30–17:00) | 'eve'(18:30–22:00)
 */
export const onsiteLectures = pgTable('onsite_lectures', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  weekday: integer('weekday').notNull(),
  slot: text('slot', { enum: ['pm', 'eve'] }).notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [index('onsite_lectures_range').on(t.startDate, t.endDate)]);

/** 강의마다 기본으로 출근하는 사람 */
export const onsiteLectureStaff = pgTable('onsite_lecture_staff', {
  lectureId: integer('lecture_id').notNull().references(() => onsiteLectures.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.lectureId, t.userId] })]);

/** 그날 그 강의에서 빠짐(off) 또는 추가 출근(on) — 개인 스케줄 변동 */
export const onsiteLectureChanges = pgTable('onsite_lecture_changes', {
  id: serial('id').primaryKey(),
  lectureId: integer('lecture_id').notNull().references(() => onsiteLectures.id, { onDelete: 'cascade' }),
  date: text('date').notNull(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['off', 'on'] }).notNull(),
  note: text('note'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  createdAt: ts('created_at').notNull(),
}, (t) => [unique('onsite_lecture_changes_one').on(t.lectureId, t.date, t.userId), index('onsite_lecture_changes_date').on(t.date)]);

/** 현장 강의 하위 업무: 그날 그 시간대(오후·저녁) 강의에서 할 일(과제 배부·시험). 그날 출근한 사람이 체크한다 */
export const onsiteItems = pgTable('onsite_items', {
  id: serial('id').primaryKey(),
  date: text('date').notNull(),
  slot: text('slot', { enum: ['pm', 'eve'] }).notNull(),
  kind: text('kind', { enum: ['task', 'test'] }).notNull(),
  text: text('text').notNull(),
  /** 종류 표시: 배포·검사·문자·출결·단어 시험·기타 */
  tag: text('tag'),
  /** 있으면 그 강의에만 보인다(기본 문자 할 일). 없으면 그날 그 시간대 강의 모두 */
  lectureId: integer('lecture_id').references(() => onsiteLectures.id, { onDelete: 'cascade' }),
  sort: integer('sort').notNull().default(0),
  doneBy: integer('done_by').references(() => users.id, { onDelete: 'set null' }),
  doneAt: ts('done_at'),
  createdAt: ts('created_at').notNull(),
}, (t) => [index('onsite_items_date').on(t.date, t.slot)]);

/** 강의·날짜마다 기본 할 일(문자)을 한 번 넣었는지. 지워도 다시 생기지 않게 */
export const onsiteDefaultsDone = pgTable('onsite_defaults_done', {
  lectureId: integer('lecture_id').notNull().references(() => onsiteLectures.id, { onDelete: 'cascade' }),
  date: text('date').notNull(),
  /** 기본 할 일 묶음 번호(나중에 더한 기본 할 일도 한 번씩 넣으려고) */
  set: integer('set').notNull().default(1),
}, (t) => [primaryKey({ columns: [t.lectureId, t.date, t.set] })]);
