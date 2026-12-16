import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { pool } from "@workspace/db";

const router: IRouter = Router();

router.get("/", (_req, res) => {
  res.json({ status: "ok" });
});

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

router.get("/health", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

// Public, DB-touching health check for manual checks and monitoring only.
// Do NOT point a frequent keep-warm ping here: it would keep the Neon database
// awake around the clock and use up the free compute allowance mid-month.
router.get("/healthz/db", async (_req, res) => {
  const started = Date.now();
  try {
    await pool.query("select 1");
    res.json({ status: "ok", db: "ok", ms: Date.now() - started });
  } catch {
    res.status(503).json({ status: "degraded", db: "unreachable" });
  }
});

export default router;
