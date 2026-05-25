export { initAuth, getAuthedClient, authStatus } from './auth.js';
export { createDraft, sendMessage, listSendAs } from './gmail.js';
export { listTaskLists, createTask, listTasks } from './tasks.js';
export type { DraftInput, SendAsAlias, TaskInput } from './types.js';
export { GoogleApiError } from './types.js';
