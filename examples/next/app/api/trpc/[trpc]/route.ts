import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { otelContext } from 'trpc-otel/server';
import { appRouter } from '../../../../server/router';

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: '/api/trpc',
    req,
    router: appRouter,
    createContext: () => ({ ...otelContext({ headers: req.headers }) }),
  });

export { handler as GET, handler as POST };
