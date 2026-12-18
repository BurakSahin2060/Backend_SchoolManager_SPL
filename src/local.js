import express from "express";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const app = express();
const db = new DatabaseSync(
  process.env.NODE_ENV === "test" ? ":memory:" : fileURLToPath(new URL("../local.sqlite", import.meta.url)),
);
db.exec(
  "CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY, revision INTEGER, data TEXT)",
);
const read = db.prepare("SELECT revision, data FROM workspace WHERE id = 1");
const write = db.prepare(`
  INSERT INTO workspace VALUES (1, 1, ?)
  ON CONFLICT(id) DO UPDATE SET revision = revision + 1, data = excluded.data
  WHERE revision = ? RETURNING revision
`);
const records = z.array(z.looseObject({ id: z.string() }));
const state = z.strictObject({
  topics: records,
  students: records,
  groups: records,
  events: records,
  assessments: records,
  slots: records,
  tasks: records,
  responses: records,
  grades: z.array(
    z.looseObject({
      studentId: z.string(),
      assessmentId: z.string(),
      value: z.number().int().min(1).max(5).nullable(),
    }),
  ),
  attendance: z.array(
    z.looseObject({
      eventId: z.string(),
      absentStudentIds: z.array(z.string()),
    }),
  ),
});
const port = Number(process.env.LOCAL_PORT || 5175);
const origin = "http://127.0.0.1:" + port;
app.use((req, res, next) => {
  if (
    req.headers.host !== "127.0.0.1:" + port ||
    (req.method === "PUT" && req.headers.origin !== origin)
  ) {
    return res.sendStatus(403);
  }
  next();
});
app.use(express.json({ limit: "2mb" }));
app.get("/api/local", (_req, res) => {
  const row = read.get();
  res
    .set("Cache-Control", "no-store")
    .json(
      row
        ? { revision: row.revision, data: JSON.parse(row.data) }
        : { revision: 0 },
    );
});
app.put("/api/local", (req, res) => {
  const parsed = z
    .object({ revision: z.number().int().nonnegative(), data: state })
    .safeParse(req.body);
  if (!parsed.success) return res.sendStatus(400);
  const { revision, data } = parsed.data;
  if ((read.get()?.revision ?? 0) !== revision) return res.sendStatus(409);
  const result = write.get(JSON.stringify(data), revision);
  if (!result) return res.sendStatus(409);
  res.json(result);
});
const root = fileURLToPath(
  new URL("../../SchoolManager_Frontend/local-dist/", import.meta.url),
);
app.use(express.static(root));
app.get(/.*/, (_req, res) => res.sendFile("index.html", { root }));
app.listen(port, "127.0.0.1", () => console.log(origin));
