// Stand-in for `firebase-functions/v2/scheduler` on Cloudflare Workers. The Worker's cron
// triggers (wrangler.jsonc) call run(); see cronForSchedule() in worker/index.ts.
export interface ScheduledEvent { scheduleTime: string; jobName?: string }

export interface ScheduleFunction {
  __trigger: 'scheduled';
  schedule: string;
  run(event?: ScheduledEvent): Promise<void>;
}

export const onSchedule = (
  schedule: string | { schedule: string; [option: string]: unknown },
  handler: (event: ScheduledEvent) => void | Promise<void>,
): ScheduleFunction => ({
  __trigger: 'scheduled',
  schedule: typeof schedule === 'string' ? schedule : schedule.schedule,
  run: async event => { await handler(event ?? { scheduleTime: new Date().toISOString() }); },
});
