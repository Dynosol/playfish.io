// Stand-in for `firebase-functions/v2` on Cloudflare Workers. Scaling options don't apply there.
export const setGlobalOptions = (options: Record<string, unknown>): void => {
  void options;
};
