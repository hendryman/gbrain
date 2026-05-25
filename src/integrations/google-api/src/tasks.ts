import { google } from 'googleapis';
import { getAuthedClient } from './auth.js';
import type { TaskInput } from './types.js';

export async function listTaskLists() {
  const auth = await getAuthedClient();
  const tasks = google.tasks({ version: 'v1', auth });
  const res = await tasks.tasklists.list({ maxResults: 100 });
  return res.data.items ?? [];
}

export async function createTask(taskListId: string, input: TaskInput) {
  const auth = await getAuthedClient();
  const tasks = google.tasks({ version: 'v1', auth });
  const res = await tasks.tasks.insert({
    tasklist: taskListId,
    requestBody: {
      title: input.title,
      notes: input.notes,
      due: input.due ? new Date(input.due).toISOString() : undefined,
    },
  });
  return res.data;
}

export async function listTasks(taskListId: string) {
  const auth = await getAuthedClient();
  const tasks = google.tasks({ version: 'v1', auth });
  const res = await tasks.tasks.list({ tasklist: taskListId, maxResults: 100, showCompleted: false });
  return res.data.items ?? [];
}
