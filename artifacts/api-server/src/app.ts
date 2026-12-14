import { publishChanges } from "./services/live";
import { appUpdatesRouter } from "./services/app-updates";
import { maintenanceRouter } from "./routes/maintenance";
import { publicPriceRouter } from "./routes/public-price";
import { existsSync } from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { importFromJson, migrationsReady, pool } from "@workspace/db";
import express, { type ErrorRequestHandler, type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();

// Hosting platforms (Replit, Railway, Render, nginx) put one proxy in front of
// the app; trust it so req.ip is the real client for login rate limiting.
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));
app.disable("x-powered-by");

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
// Over-the-air updates for the phone app (public manifest/assets; token-protected
// publish). Mounted before the global JSON parser: a published update is large.
app.use("/api/app-updates", appUpdatesRouter);
app.use("/api/maintenance", maintenanceRouter);
// Read-only price API for outside systems (phone line); key in PRICE_API_KEY.
app.use("/api/public", publicPriceRouter);

// One-time data move from the old server: POST a JSON export with the secret
// IMPORT_TOKEN (set in the hosting variables, removed afterwards). Mounted before
// the global JSON parser because the export is larger than its 100 KB limit.
app.post("/api/system/import", express.json({ limit: "100mb" }), async (req, res, next) => {
  try {
    const expected = process.env.IMPORT_TOKEN ?? "";
    const given = String(req.get("x-import-token") ?? "");
    const valid = expected.length >= 24 && given.length === expected.length
      && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!valid) {
      res.status(403).json({ error: "import disabled or wrong token" });
      return;
    }
    await migrationsReady;
    const messages: string[] = [];
    const result = await importFromJson(req.body ?? {}, pool, (message) => { messages.push(message); logger.info(message); });
    res.status(result.imported ? 200 : 409).json({ ...result, messages });
  } catch (error) {
    next(error);
  }
});

app.use(cors({ credentials: true, origin: true }));
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Live data (connection status, counts): never cached by browsers or the phone app's
// HTTP client, so a screen can never show an old "not connected" after a restart.
app.set("etag", false);
app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
app.use("/api", publishChanges);
app.use("/api", router);

// Outside Replit the same server also serves the built web app, so one Railway
// service (one URL, one cookie domain) runs everything.
const webDir = path.resolve(process.env.WEB_DIST_DIR || path.resolve(process.cwd(), "artifacts/price-bot/dist/public"));
if (existsSync(path.join(webDir, "index.html"))) {
  app.use("/assets", express.static(path.join(webDir, "assets"), { immutable: true, maxAge: "1y", fallthrough: false }));
  app.use(express.static(webDir, {
    index: false,
    maxAge: "1h",
    // The service worker and manifest must update as soon as a new version ships.
    setHeaders: (res, filePath) => {
      if (/(?:sw\.js|manifest\.webmanifest)$/u.test(filePath)) res.setHeader("Cache-Control", "no-cache");
    },
  }));
  app.get(/^\/(?!api(?:\/|$)).*/, (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(webDir, "index.html"));
  });
  logger.info({ webDir }, "Serving web app");
}

// Validation problems are the caller's fault (400); anything else is logged with
// full detail on the server and answered with a generic message.
const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const error = err as { name?: string; status?: number; statusCode?: number; type?: string };
  const status = error?.status ?? error?.statusCode;
  if (error?.name === "ZodError" || error?.type === "entity.parse.failed" || (status && status >= 400 && status < 500)) {
    res.status(status && status >= 400 && status < 500 ? status : 400).json({ error: "הנתונים שנשלחו אינם תקינים." });
    return;
  }
  req.log.error({ err }, "Unhandled request error");
  if (res.headersSent) return;
  res.status(500).json({ error: "אירעה שגיאה בשרת. נסו שוב בעוד רגע." });
};
app.use(errorHandler);

export default app;
