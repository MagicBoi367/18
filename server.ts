import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_FILE = path.join(DATA_DIR, 'realtime-store.json');

const VALID_SLICES = new Set([
  'questions',
  'questionBankFiles',
  'exams',
  'submissions',
  'privateClasses',
  'classJoinRequests',
  'classMaterials',
  'classAssignments',
  'assignmentSubmissions',
  'classSchedules',
  'classFeedPosts',
  'systemConfig',
  'accounts',
  'customSubjects',
  'teacherAlerts',
  'systemLogs',
  'supportChats',
]);

interface StoreFileShape {
  initialized: boolean;
  version: number;
  data: Record<string, unknown>;
}

const storeState: StoreFileShape = {
  initialized: false,
  version: 0,
  data: {},
};

function loadStoreFromDisk(): void {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<StoreFileShape>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.initialized &&
      parsed.data &&
      typeof parsed.data === 'object'
    ) {
      storeState.initialized = true;
      storeState.version = typeof parsed.version === 'number' ? parsed.version : 1;
      for (const [k, v] of Object.entries(parsed.data)) {
        if (VALID_SLICES.has(k)) {
          storeState.data[k] = v;
        }
      }
    }
  } catch (err) {
    console.error('[realtime] Failed to load store from disk:', err);
  }
}

let flushTimer: NodeJS.Timeout | null = null;

function flushStoreSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(storeState), 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  } catch (err) {
    console.error('[realtime] Failed to flush store to disk:', err);
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushStoreSync();
  }, 120);
}

interface IncomingMutation {
  type?: string;
  slice?: string;
  value?: unknown;
  patches?: Record<string, unknown>;
  item?: { id?: string } & Record<string, unknown>;
  prepend?: boolean;
  id?: string;
  alert?: { id?: string } & Record<string, unknown>;
  entry?: { id?: string } & Record<string, unknown>;
  threadId?: string;
  userId?: string;
  userName?: string;
  userEmail?: string;
  userRole?: string;
  message?: {
    id?: string;
    threadId?: string;
    senderId?: string;
    senderName?: string;
    senderRole?: string;
    text?: string;
    attachments?: Array<{
      name?: string;
      mimeType?: string;
      size?: number;
      dataUrl?: string;
    }>;
    createdAt?: string;
  };
  viewerRole?: string;
  status?: 'open' | 'resolved';
  data?: Record<string, unknown>;
  clientId?: string;
  actorId?: string;
}

interface ServerAccountRecord {
  id: string;
  role: string;
  fullName?: string;
}

interface ServerQuestionBankFileRecord {
  id: string;
  uploaderId: string;
  uploaderRole?: string;
  fileName: string;
  uploadedAt?: string;
  [key: string]: unknown;
}

function getValidServerStaffAccounts(): Map<string, ServerAccountRecord> {
  const map = new Map<string, ServerAccountRecord>();
  const rawAccounts = storeState.data.accounts;
  if (!Array.isArray(rawAccounts)) return map;
  for (const entry of rawAccounts) {
    if (!entry || typeof entry !== 'object') continue;
    const acc = entry as Partial<ServerAccountRecord>;
    if (
      typeof acc.id === 'string' &&
      acc.id &&
      (acc.role === 'admin' || acc.role === 'teacher')
    ) {
      map.set(acc.id, {
        id: acc.id,
        role: acc.role,
        fullName: acc.fullName,
      });
    }
  }
  return map;
}

function sanitizeQuestionBankFilesList(rawFiles: unknown): ServerQuestionBankFileRecord[] {
  if (!Array.isArray(rawFiles)) return [];
  const hasAccounts = Array.isArray(storeState.data.accounts);
  const validStaff = getValidServerStaffAccounts();

  return rawFiles.filter((item): item is ServerQuestionBankFileRecord => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Partial<ServerQuestionBankFileRecord>;
    if (
      typeof rec.id !== 'string' ||
      !rec.id ||
      typeof rec.uploaderId !== 'string' ||
      !rec.uploaderId ||
      typeof rec.fileName !== 'string' ||
      !rec.fileName
    ) {
      return false;
    }
    if (rec.uploaderRole === 'student') return false;
    if (hasAccounts && !validStaff.has(rec.uploaderId)) return false;
    return true;
  });
}

function getServerActorById(actorId: string | undefined): ServerAccountRecord | null {
  if (!actorId) return null;
  const rawAccounts = storeState.data.accounts;
  if (!Array.isArray(rawAccounts)) return null;
  const found = rawAccounts.find(
    (a): a is ServerAccountRecord =>
      Boolean(a) &&
      typeof a === 'object' &&
      typeof (a as ServerAccountRecord).id === 'string' &&
      (a as ServerAccountRecord).id === actorId,
  );
  return found ?? null;
}

function filterQuestionBankFilesForActor(
  actorId: string | undefined,
): { allowed: boolean; files: ServerQuestionBankFileRecord[] } {
  const actor = getServerActorById(actorId);
  if (!actor || actor.role === 'student') {
    return { allowed: false, files: [] };
  }
  const cleanFiles = sanitizeQuestionBankFilesList(storeState.data.questionBankFiles);
  const scoped =
    actor.role === 'admin'
      ? cleanFiles
      : cleanFiles.filter((f) => f.uploaderId === actor.id);
  scoped.sort(
    (a, b) =>
      (Date.parse(String(b.uploadedAt ?? '')) || 0) -
      (Date.parse(String(a.uploadedAt ?? '')) || 0),
  );
  return { allowed: true, files: scoped };
}

interface ServerPrivateClassRecord {
  id: string;
  ownerTeacherId?: string;
  name?: string;
  [key: string]: unknown;
}

interface ServerClassJoinRequestRecord {
  id: string;
  classId: string;
  studentUserId: string;
  status?: string;
  [key: string]: unknown;
}

const CLASS_CONTENT_SLICES = new Set([
  'classMaterials',
  'classAssignments',
  'classSchedules',
  'classFeedPosts',
]);

function isSampleOrGuestStudentIdServer(studentUserId: unknown): boolean {
  if (typeof studentUserId !== 'string') return true;
  const id = studentUserId.trim();
  return (
    !id ||
    id === 'guest_student' ||
    id.startsWith('demo_student_') ||
    id.startsWith('sample_')
  );
}

function sanitizePrivateClassesList(rawClasses: unknown): ServerPrivateClassRecord[] {
  if (!Array.isArray(rawClasses)) return [];
  const hasAccounts = Array.isArray(storeState.data.accounts);
  const validStaff = getValidServerStaffAccounts();

  return rawClasses.filter((item): item is ServerPrivateClassRecord => {
    if (!item || typeof item !== 'object') return false;
    const cls = item as Partial<ServerPrivateClassRecord>;
    if (typeof cls.id !== 'string' || !cls.id) return false;
    if (typeof cls.ownerTeacherId !== 'string' || !cls.ownerTeacherId) return false;
    if (hasAccounts && !validStaff.has(cls.ownerTeacherId)) return false;
    return true;
  });
}

function sanitizeClassJoinRequestsList(
  rawRequests: unknown,
  classesOverride?: ServerPrivateClassRecord[],
): ServerClassJoinRequestRecord[] {
  if (!Array.isArray(rawRequests)) return [];
  const rawAccounts = storeState.data.accounts;
  const hasAccounts = Array.isArray(rawAccounts);
  const studentAccountIds = new Set<string>();
  const staffAccountIds = new Set<string>();
  if (hasAccounts) {
    for (const entry of rawAccounts) {
      if (!entry || typeof entry !== 'object') continue;
      const acc = entry as Partial<ServerAccountRecord>;
      if (typeof acc.id !== 'string' || !acc.id) continue;
      if (acc.role === 'student') {
        studentAccountIds.add(acc.id);
      } else if (acc.role === 'admin' || acc.role === 'teacher') {
        staffAccountIds.add(acc.id);
      }
    }
  }

  const validClasses = classesOverride ?? sanitizePrivateClassesList(storeState.data.privateClasses);
  const validClassIds = new Set(validClasses.map((c) => c.id));
  const hasClasses = Array.isArray(classesOverride ?? storeState.data.privateClasses);

  return rawRequests.filter((item): item is ServerClassJoinRequestRecord => {
    if (!item || typeof item !== 'object') return false;
    const req = item as Partial<ServerClassJoinRequestRecord>;
    if (
      typeof req.id !== 'string' ||
      !req.id ||
      typeof req.classId !== 'string' ||
      !req.classId ||
      typeof req.studentUserId !== 'string' ||
      !req.studentUserId
    ) {
      return false;
    }
    if (isSampleOrGuestStudentIdServer(req.studentUserId)) return false;
    if (staffAccountIds.has(req.studentUserId) || /^(AD|GV)\d{4}$/i.test(req.studentUserId)) {
      return false;
    }
    if (hasAccounts && !studentAccountIds.has(req.studentUserId)) return false;
    if (hasClasses && !validClassIds.has(req.classId)) return false;
    return true;
  });
}

function canActorManageClassServer(
  actor: ServerAccountRecord | null,
  targetClass: ServerPrivateClassRecord | undefined | null,
): boolean {
  if (!actor || !targetClass) return false;
  if (actor.role === 'admin') return true;
  if (actor.role === 'teacher') {
    return Boolean(targetClass.ownerTeacherId && targetClass.ownerTeacherId === actor.id);
  }
  return false;
}

function getServerClassById(classId: string | undefined): ServerPrivateClassRecord | null {
  if (!classId || !Array.isArray(storeState.data.privateClasses)) return null;
  const found = (storeState.data.privateClasses as ServerPrivateClassRecord[]).find(
    (c) => c && c.id === classId,
  );
  return found ?? null;
}

function filterClassesForActor(actorId: string | undefined): {
  allowed: boolean;
  classes: ServerPrivateClassRecord[];
  joinRequests: ServerClassJoinRequestRecord[];
} {
  const actor = getServerActorById(actorId);
  if (!actor || actor.role === 'student') {
    return { allowed: false, classes: [], joinRequests: [] };
  }
  const cleanClasses = sanitizePrivateClassesList(storeState.data.privateClasses);
  const scopedClasses =
    actor.role === 'admin'
      ? cleanClasses
      : cleanClasses.filter((c) => c.ownerTeacherId === actor.id);
  const scopedIds = new Set(scopedClasses.map((c) => c.id));
  const cleanRequests = sanitizeClassJoinRequestsList(
    storeState.data.classJoinRequests,
    cleanClasses,
  ).filter((r) => scopedIds.has(r.classId));
  return { allowed: true, classes: scopedClasses, joinRequests: cleanRequests };
}

function applyMutation(msg: IncomingMutation): {
  ok: boolean;
  broadcastPayload?: Record<string, unknown>;
} {
  const now = Date.now();
  const sourceClientId = typeof msg.clientId === 'string' ? msg.clientId : '';

  switch (msg.type) {
    case 'seed:init': {
      if (storeState.initialized || !msg.data || typeof msg.data !== 'object') {
        return { ok: true };
      }
      for (const [k, v] of Object.entries(msg.data)) {
        if (VALID_SLICES.has(k) && v !== undefined) {
          storeState.data[k] = v;
        }
      }
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'snapshot',
          reason: 'seed',
          initialized: true,
          version: storeState.version,
          serverTime: now,
          data: storeState.data,
          sourceClientId,
        },
      };
    }

    case 'reset:all': {
      if (!msg.data || typeof msg.data !== 'object') {
        return { ok: false };
      }
      const nextData: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(msg.data)) {
        if (VALID_SLICES.has(k) && v !== undefined) {
          nextData[k] = v;
        }
      }
      storeState.data = nextData;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'snapshot',
          reason: 'reset',
          initialized: true,
          version: storeState.version,
          serverTime: now,
          data: storeState.data,
          sourceClientId,
        },
      };
    }

    case 'slice:set': {
      if (!msg.slice || !VALID_SLICES.has(msg.slice)) {
        return { ok: false };
      }
      if (msg.slice === 'privateClasses' && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        if (!actor || actor.role === 'student') {
          return { ok: false };
        }
      }
      const nextValue =
        msg.slice === 'questionBankFiles'
          ? sanitizeQuestionBankFilesList(msg.value)
          : msg.slice === 'privateClasses'
            ? sanitizePrivateClassesList(msg.value)
            : msg.slice === 'classJoinRequests'
              ? sanitizeClassJoinRequestsList(msg.value)
              : msg.value;
      storeState.data[msg.slice] = nextValue;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'slice:updated',
          slice: msg.slice,
          value: nextValue,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'batch:set': {
      if (!msg.patches || typeof msg.patches !== 'object') {
        return { ok: false };
      }
      const nextClassesOverride = Array.isArray(msg.patches.privateClasses)
        ? sanitizePrivateClassesList(msg.patches.privateClasses)
        : undefined;
      const cleanPatches: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(msg.patches)) {
        if (VALID_SLICES.has(k) && v !== undefined) {
          const sanitizedVal =
            k === 'questionBankFiles'
              ? sanitizeQuestionBankFilesList(v)
              : k === 'privateClasses'
                ? nextClassesOverride ?? sanitizePrivateClassesList(v)
                : k === 'classJoinRequests'
                  ? sanitizeClassJoinRequestsList(v, nextClassesOverride)
                  : v;
          storeState.data[k] = sanitizedVal;
          cleanPatches[k] = sanitizedVal;
        }
      }
      if (Object.keys(cleanPatches).length === 0) {
        return { ok: true };
      }
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'batch:updated',
          patches: cleanPatches,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'item:upsert': {
      if (
        !msg.slice ||
        !VALID_SLICES.has(msg.slice) ||
        !msg.item ||
        typeof msg.item !== 'object' ||
        typeof msg.item.id !== 'string'
      ) {
        return { ok: false };
      }

      if (msg.slice === 'classJoinRequests') {
        const reqItem = msg.item as unknown as Partial<ServerClassJoinRequestRecord>;
        if (
          isSampleOrGuestStudentIdServer(reqItem.studentUserId) ||
          (typeof reqItem.studentUserId === 'string' && /^(AD|GV)\d{4}$/i.test(reqItem.studentUserId))
        ) {
          return { ok: false };
        }
        const stuAcc = getServerActorById(
          typeof reqItem.studentUserId === 'string' ? reqItem.studentUserId : undefined,
        );
        if (stuAcc && stuAcc.role !== 'student') {
          return { ok: false };
        }
        if (typeof msg.actorId === 'string') {
          const actor = getServerActorById(msg.actorId);
          if (!actor) return { ok: false };
          if (actor.role === 'student') {
            if (reqItem.studentUserId !== actor.id) return { ok: false };
          } else {
            const cls = getServerClassById(reqItem.classId);
            if (!canActorManageClassServer(actor, cls)) return { ok: false };
          }
        }
      } else if (msg.slice === 'privateClasses' && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        if (!actor || actor.role === 'student') return { ok: false };
        const existingCls = getServerClassById(msg.item.id);
        const incomingCls = msg.item as unknown as ServerPrivateClassRecord;
        if (existingCls) {
          if (!canActorManageClassServer(actor, existingCls)) return { ok: false };
        } else if (actor.role !== 'admin' && incomingCls.ownerTeacherId !== actor.id) {
          return { ok: false };
        }
      } else if (CLASS_CONTENT_SLICES.has(msg.slice) && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        const classId =
          typeof (msg.item as { classId?: unknown }).classId === 'string'
            ? ((msg.item as { classId: string }).classId)
            : undefined;
        const targetClass = getServerClassById(classId);
        if (targetClass && !canActorManageClassServer(actor, targetClass)) {
          return { ok: false };
        }
      }

      const current = Array.isArray(storeState.data[msg.slice])
        ? ([...(storeState.data[msg.slice] as Array<{ id?: string }>)] as Array<{
            id?: string;
          }>)
        : [];
      const idx = current.findIndex((entry) => entry && entry.id === msg.item?.id);
      if (idx >= 0) {
        current[idx] = msg.item;
      } else if (msg.prepend !== false) {
        current.unshift(msg.item);
      } else {
        current.push(msg.item);
      }
      storeState.data[msg.slice] =
        msg.slice === 'classJoinRequests'
          ? sanitizeClassJoinRequestsList(current)
          : current;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'item:upserted',
          slice: msg.slice,
          item: msg.item,
          prepend: msg.prepend !== false,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'item:remove': {
      if (!msg.slice || !VALID_SLICES.has(msg.slice) || typeof msg.id !== 'string') {
        return { ok: false };
      }
      const current = Array.isArray(storeState.data[msg.slice])
        ? (storeState.data[msg.slice] as Array<{
            id?: string;
            uploaderId?: string;
            classId?: string;
            ownerTeacherId?: string;
            studentUserId?: string;
          }>)
        : [];
      if (msg.slice === 'questionBankFiles' && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        const target = current.find((entry) => entry?.id === msg.id);
        if (!actor || actor.role === 'student') {
          return { ok: false };
        }
        if (target && actor.role !== 'admin' && target.uploaderId !== actor.id) {
          return { ok: false };
        }
      } else if (msg.slice === 'privateClasses' && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        const target = current.find((entry) => entry?.id === msg.id);
        if (target && !canActorManageClassServer(actor, target as ServerPrivateClassRecord)) {
          return { ok: false };
        }
      } else if (
        (CLASS_CONTENT_SLICES.has(msg.slice) || msg.slice === 'assignmentSubmissions') &&
        typeof msg.actorId === 'string'
      ) {
        const actor = getServerActorById(msg.actorId);
        const target = current.find((entry) => entry?.id === msg.id);
        const targetClass = target?.classId ? getServerClassById(target.classId) : null;
        if (targetClass && !canActorManageClassServer(actor, targetClass)) {
          return { ok: false };
        }
      } else if (msg.slice === 'classJoinRequests' && typeof msg.actorId === 'string') {
        const actor = getServerActorById(msg.actorId);
        const target = current.find((entry) => entry?.id === msg.id);
        if (target && actor) {
          if (actor.role === 'student') {
            if (target.studentUserId !== actor.id) return { ok: false };
          } else {
            const targetClass = target.classId ? getServerClassById(target.classId) : null;
            if (targetClass && !canActorManageClassServer(actor, targetClass)) {
              return { ok: false };
            }
          }
        }
      }
      const next = current.filter((entry) => entry?.id !== msg.id);
      storeState.data[msg.slice] = next;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'item:removed',
          slice: msg.slice,
          id: msg.id,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'alert:push': {
      if (!msg.alert || typeof msg.alert !== 'object' || typeof msg.alert.id !== 'string') {
        return { ok: false };
      }
      const current = Array.isArray(storeState.data.teacherAlerts)
        ? (storeState.data.teacherAlerts as Array<{ id?: string }>)
        : [];
      const alreadyExists = current.some((a) => a?.id === msg.alert?.id);
      const next = alreadyExists
        ? current
        : [msg.alert, ...current].slice(0, 60);
      storeState.data.teacherAlerts = next;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'alert:new',
          alert: msg.alert,
          alerts: next,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'log:append': {
      if (!msg.entry || typeof msg.entry !== 'object' || typeof msg.entry.id !== 'string') {
        return { ok: false };
      }
      const current = Array.isArray(storeState.data.systemLogs)
        ? (storeState.data.systemLogs as Array<{ id?: string }>)
        : [];
      const alreadyExists = current.some((l) => l?.id === msg.entry?.id);
      const next = alreadyExists
        ? current
        : [msg.entry, ...current].slice(0, 500);
      storeState.data.systemLogs = next;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'log:new',
          entry: msg.entry,
          logs: next,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'support:message': {
      const m = msg.message;
      const threadId = typeof msg.threadId === 'string' ? msg.threadId.trim() : '';
      const rawText = m && typeof m === 'object' && typeof m.text === 'string' ? m.text.trim() : '';
      const rawAttachments =
        m && typeof m === 'object' && Array.isArray(m.attachments)
          ? m.attachments
              .filter(
                (a): a is { name: string; mimeType?: string; size?: number; dataUrl: string } =>
                  Boolean(a) &&
                  typeof a === 'object' &&
                  typeof a.name === 'string' &&
                  typeof a.dataUrl === 'string' &&
                  a.name.trim().length > 0 &&
                  a.dataUrl.length > 0,
              )
              .slice(0, 4)
              .map((a) => ({
                name: a.name.trim().slice(0, 200),
                mimeType:
                  typeof a.mimeType === 'string' && a.mimeType.trim()
                    ? a.mimeType.trim().slice(0, 120)
                    : 'application/octet-stream',
                size: typeof a.size === 'number' && Number.isFinite(a.size) ? Math.max(0, a.size) : 0,
                dataUrl: a.dataUrl,
              }))
          : [];
      if (
        !threadId ||
        !m ||
        typeof m !== 'object' ||
        typeof m.id !== 'string' ||
        (!rawText && rawAttachments.length === 0)
      ) {
        return { ok: false };
      }

      type ServerSupportAttachment = {
        name: string;
        mimeType: string;
        size: number;
        dataUrl: string;
      };
      type ServerSupportMsg = {
        id: string;
        threadId: string;
        senderId: string;
        senderName: string;
        senderRole: string;
        text: string;
        attachments?: ServerSupportAttachment[];
        createdAt: string;
      };
      type ServerSupportThread = {
        id: string;
        userId: string;
        userName: string;
        userEmail?: string;
        userRole: string;
        status: 'open' | 'resolved';
        updatedAt: string;
        unreadForAdmin: number;
        unreadForUser: number;
        messages: ServerSupportMsg[];
      };

      const current = Array.isArray(storeState.data.supportChats)
        ? ([...(storeState.data.supportChats as ServerSupportThread[])])
        : [];
      const existingIdx = current.findIndex((t) => t && t.id === threadId);
      const cleanMsg: ServerSupportMsg = {
        id: m.id,
        threadId,
        senderId: typeof m.senderId === 'string' ? m.senderId : 'guest',
        senderName: typeof m.senderName === 'string' ? m.senderName : 'User',
        senderRole: typeof m.senderRole === 'string' ? m.senderRole : 'guest',
        text: rawText,
        ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
        createdAt:
          typeof m.createdAt === 'string' ? m.createdAt : new Date(now).toISOString(),
      };
      const isFromAdmin = cleanMsg.senderRole === 'admin';

      if (existingIdx >= 0) {
        const existing = current[existingIdx];
        const msgs = Array.isArray(existing.messages) ? [...existing.messages] : [];
        if (msgs.some((item) => item?.id === cleanMsg.id)) {
          return { ok: true };
        }
        msgs.push(cleanMsg);
        const updated: ServerSupportThread = {
          ...existing,
          userName: !isFromAdmin && typeof msg.userName === 'string' && msg.userName.trim()
            ? msg.userName.trim()
            : existing.userName,
          userEmail: !isFromAdmin && typeof msg.userEmail === 'string'
            ? msg.userEmail
            : existing.userEmail,
          userRole: !isFromAdmin && typeof msg.userRole === 'string'
            ? msg.userRole
            : existing.userRole,
          status: !isFromAdmin ? 'open' : existing.status,
          updatedAt: cleanMsg.createdAt,
          unreadForAdmin: isFromAdmin
            ? existing.unreadForAdmin
            : (existing.unreadForAdmin || 0) + 1,
          unreadForUser: isFromAdmin
            ? (existing.unreadForUser || 0) + 1
            : existing.unreadForUser,
          messages: msgs.slice(-200),
        };
        current.splice(existingIdx, 1);
        current.unshift(updated);
      } else {
        const createdThread: ServerSupportThread = {
          id: threadId,
          userId: typeof msg.userId === 'string' ? msg.userId : cleanMsg.senderId,
          userName:
            typeof msg.userName === 'string' && msg.userName.trim()
              ? msg.userName.trim()
              : cleanMsg.senderName,
          userEmail: typeof msg.userEmail === 'string' ? msg.userEmail : undefined,
          userRole: typeof msg.userRole === 'string' ? msg.userRole : cleanMsg.senderRole,
          status: 'open',
          updatedAt: cleanMsg.createdAt,
          unreadForAdmin: isFromAdmin ? 0 : 1,
          unreadForUser: isFromAdmin ? 1 : 0,
          messages: [cleanMsg],
        };
        current.unshift(createdThread);
      }

      storeState.data.supportChats = current;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'slice:updated',
          slice: 'supportChats',
          value: current,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'support:mark_read': {
      const threadId = typeof msg.threadId === 'string' ? msg.threadId.trim() : '';
      if (!threadId) return { ok: false };
      const current = Array.isArray(storeState.data.supportChats)
        ? (storeState.data.supportChats as Array<Record<string, unknown>>)
        : [];
      let changed = false;
      const viewerIsAdmin = msg.viewerRole === 'admin';
      const next = current.map((t) => {
        if (!t || t.id !== threadId) return t;
        const field = viewerIsAdmin ? 'unreadForAdmin' : 'unreadForUser';
        if (t[field] === 0) return t;
        changed = true;
        return { ...t, [field]: 0 };
      });
      if (!changed) return { ok: true };
      storeState.data.supportChats = next;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'slice:updated',
          slice: 'supportChats',
          value: next,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    case 'support:thread_status': {
      const threadId = typeof msg.threadId === 'string' ? msg.threadId.trim() : '';
      const status = msg.status === 'resolved' ? 'resolved' : msg.status === 'open' ? 'open' : null;
      if (!threadId || !status) return { ok: false };
      const current = Array.isArray(storeState.data.supportChats)
        ? (storeState.data.supportChats as Array<Record<string, unknown>>)
        : [];
      let changed = false;
      const next = current.map((t) => {
        if (!t || t.id !== threadId || t.status === status) return t;
        changed = true;
        return { ...t, status };
      });
      if (!changed) return { ok: true };
      storeState.data.supportChats = next;
      storeState.initialized = true;
      storeState.version += 1;
      scheduleFlush();
      return {
        ok: true,
        broadcastPayload: {
          type: 'slice:updated',
          slice: 'supportChats',
          value: next,
          version: storeState.version,
          serverTime: now,
          sourceClientId,
        },
      };
    }

    default:
      return { ok: false };
  }
}

async function startServer(): Promise<void> {
  loadStoreFromDisk();

  const app = express();
  app.use(express.json({ limit: '15mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  function broadcastJson(payload: Record<string, unknown>, excludeWs?: WebSocket): void {
    const serialized = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client === excludeWs) continue;
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'snapshot',
        reason: 'connect',
        initialized: storeState.initialized,
        version: storeState.version,
        serverTime: Date.now(),
        data: storeState.data,
      }),
    );

    ws.on('message', (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const msg = JSON.parse(text) as IncomingMutation;
        if (msg.type === 'ping') {
          ws.send(
            JSON.stringify({
              type: 'pong',
              serverTime: Date.now(),
              version: storeState.version,
            }),
          );
          return;
        }
        if (msg.type === 'snapshot:request') {
          ws.send(
            JSON.stringify({
              type: 'snapshot',
              reason: 'sync',
              initialized: storeState.initialized,
              version: storeState.version,
              serverTime: Date.now(),
              data: storeState.data,
            }),
          );
          return;
        }
        const res = applyMutation(msg);
        if (res.broadcastPayload) {
          const isSnapshotAll = res.broadcastPayload.type === 'snapshot';
          broadcastJson(res.broadcastPayload, isSnapshotAll ? undefined : ws);
        }
      } catch (err) {
        console.error('[realtime] WS message error:', err);
      }
    });
  });

  // Periodic server clock sync heartbeat (every 20 seconds)
  const heartbeatInterval = setInterval(() => {
    broadcastJson({
      type: 'heartbeat',
      serverTime: Date.now(),
      version: storeState.version,
    });
  }, 20_000);
  heartbeatInterval.unref();

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      serverTime: Date.now(),
      version: storeState.version,
      initialized: storeState.initialized,
    });
  });

  app.get('/api/realtime/state', (_req, res) => {
    res.json({
      initialized: storeState.initialized,
      version: storeState.version,
      serverTime: Date.now(),
      data: storeState.data,
    });
  });

  app.get('/api/question-bank/files', (req, res) => {
    const actorIdRaw = req.header('x-actor-id') || req.query.actorId;
    const actorId = typeof actorIdRaw === 'string' ? actorIdRaw.trim() : '';
    const scoped = filterQuestionBankFilesForActor(actorId);
    if (!scoped.allowed) {
      res.status(403).json({
        ok: false,
        error: 'Không có quyền truy cập Ngân hàng câu hỏi.',
        files: [],
      });
      return;
    }
    res.json({
      ok: true,
      initialized: storeState.initialized,
      files: scoped.files,
    });
  });

  app.get('/api/classes', (req, res) => {
    const actorIdRaw = req.header('x-actor-id') || req.query.actorId;
    const actorId = typeof actorIdRaw === 'string' ? actorIdRaw.trim() : '';
    const scoped = filterClassesForActor(actorId);
    if (!scoped.allowed) {
      res.status(403).json({
        ok: false,
        error: 'Không có quyền truy cập danh sách lớp học quản trị.',
        classes: [],
        joinRequests: [],
      });
      return;
    }
    res.json({
      ok: true,
      initialized: storeState.initialized,
      classes: scoped.classes,
      joinRequests: scoped.joinRequests,
    });
  });

  app.delete('/api/question-bank/files/:id', (req, res) => {
    const actorIdRaw = req.header('x-actor-id') || req.query.actorId;
    const actorId = typeof actorIdRaw === 'string' ? actorIdRaw.trim() : '';
    const fileId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!actorId || !fileId) {
      res.status(400).json({ ok: false, error: 'Thiếu thông tin xác thực hoặc mã tệp.' });
      return;
    }
    const actor = getServerActorById(actorId);
    if (!actor || actor.role === 'student') {
      res.status(403).json({ ok: false, error: 'Tài khoản không có quyền xóa tệp.' });
      return;
    }
    const current = Array.isArray(storeState.data.questionBankFiles)
      ? (storeState.data.questionBankFiles as ServerQuestionBankFileRecord[])
      : [];
    const target = current.find((f) => f && f.id === fileId);
    if (!target) {
      res.status(404).json({ ok: false, error: 'Không tìm thấy tệp.' });
      return;
    }
    if (actor.role !== 'admin' && target.uploaderId !== actor.id) {
      res.status(403).json({ ok: false, error: 'Bạn chỉ có quyền xóa tệp do chính mình tải lên.' });
      return;
    }
    const result = applyMutation({
      type: 'item:remove',
      slice: 'questionBankFiles',
      id: fileId,
      actorId: actor.id,
    });
    if (result.broadcastPayload) {
      broadcastJson(result.broadcastPayload);
    }
    res.json({ ok: true, id: fileId });
  });

  app.post('/api/realtime/mutate', (req, res) => {
    const body = req.body as IncomingMutation | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ ok: false, error: 'Invalid mutation payload' });
      return;
    }
    const result = applyMutation(body);
    if (!result.ok) {
      res.status(400).json({ ok: false, error: 'Unsupported mutation' });
      return;
    }
    if (result.broadcastPayload) {
      broadcastJson(result.broadcastPayload);
    }
    res.json({
      ok: true,
      version: storeState.version,
      serverTime: Date.now(),
    });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    process.env.DISABLE_HMR = 'true';
    const vite = await createViteServer({
      plugins: [
        {
          name: 'disable-hmr-client-ws',
          enforce: 'post',
          transform(code, id) {
            const cleanId = id.split('?')[0].replace(/\\/g, '/');
            if (!cleanId.endsWith('/vite/dist/client/client.mjs')) return null;
            return {
              code: code.replace(
                'transport.connect(createHMRHandler(handleMessage));',
                '/* HMR WebSocket disabled in AI Studio dev environment */',
              ),
              map: null,
            };
          },
        },
      ],
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[realtime] NTPEXION server listening on http://0.0.0.0:${PORT}`);
  });

  const handleShutdown = () => {
    clearInterval(heartbeatInterval);
    flushStoreSync();
    process.exit(0);
  };
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
}

void startServer();
