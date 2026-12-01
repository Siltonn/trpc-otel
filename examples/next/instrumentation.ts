// Next.js calls register() once per server process. The SDK setup lives in a Node-only file.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./instrumentation.node');
}
