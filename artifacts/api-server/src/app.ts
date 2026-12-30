import express, { type Express } from "express";
import pinoHttp from "pino-http";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes";
import { proxyHops } from "./lib/client-address";
import { apiErrorHandler } from "./lib/failure";
import { logger } from "./lib/logger";
import { securityHeaders } from "./lib/security-headers";

const app: Express = express();
app.disable("x-powered-by");
app.use(securityHeaders);

// Lets req.ip be the visitor's address instead of the proxy's (see lib/client-address.ts).
const hops = proxyHops();
app.set("trust proxy", hops ?? false);
if (hops === null) {
  logger.warn("TRUST_PROXY_HOPS is not set: limits on verification codes per visitor address are off.");
}

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Disable caching for all API routes — query params change results but ETags
// are body-based so identical result sets (e.g. same 37 members) return 304
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  next();
});

app.use("/api", router);
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "This feature could not be found. The website may have been updated: refresh the page and try again." });
});
app.use("/api", apiErrorHandler);

// In production, serve the built frontend and handle SPA fallback
if (process.env.NODE_ENV === "production") {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = path.resolve(__dirname, "../../gurukul/dist/public");
  app.use(express.static(frontendDist));
  app.get("/{*catchall}", (_req, res) => {
    res.sendFile(path.join(frontendDist, "index.html"));
  });
}

export default app;
