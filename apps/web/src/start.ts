import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { runWithSecurityHeaders } from "./server/security-headers";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

// First in the list, so it wraps every response, including the CSRF refusal and Clerk's redirects.
const securityHeadersMiddleware = createMiddleware({ type: "request" }).server(({ next }) => runWithSecurityHeaders(() => next()));

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [securityHeadersMiddleware, csrfMiddleware, clerkMiddleware()],
  };
});
