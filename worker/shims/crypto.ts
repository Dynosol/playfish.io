// Stand-in for Node's `crypto` on Cloudflare Workers: functions/src only uses randomUUID.
export const randomUUID = (): string => crypto.randomUUID();
