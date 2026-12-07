jest.mock("../../src/db", () => ({
  pool: { query: jest.fn(), end: jest.fn() },
}));
jest.mock("jsonwebtoken", () => ({ verify: jest.fn() }));

const request = require("supertest");
const express = require("express");
const { pool } = require("../../src/db");
const jwt = require("jsonwebtoken");
const examenesRoutes = require("../../src/routes/examenes");

const app = express();
app.use(express.json());
app.use("/examenes", examenesRoutes);

const EXAMEN = {
  id: 1,
  paciente_id: 7,
  tipo_examen_medico_id: 1,
  tipo_examen_nombre: "Hemograma",
};

function mockDb({ roles = ["medico"], pacienteDelUsuario = null } = {}) {
  pool.query.mockImplementation(async (sql) => {
    if (/FROM usuario_roles/i.test(sql))
      return { rows: roles.map((nombre) => ({ nombre })) };
    if (/SELECT id FROM pacientes WHERE usuario_id/i.test(sql))
      return { rows: pacienteDelUsuario ? [{ id: pacienteDelUsuario }] : [] };
    if (/FROM examen_medico em/i.test(sql)) return { rows: [EXAMEN] };
    if (/UPDATE examen_medico|DELETE FROM examen_medico/i.test(sql))
      return { rows: [{ id: 1 }] };
    return { rows: [] };
  });
}
const auth = (r) => r.set("Authorization", "Bearer fake-token");
const sqls = () => pool.query.mock.calls.map(([sql]) => sql);

afterAll(async () => await pool.end());
beforeEach(() => {
  jest.clearAllMocks();
  jwt.verify.mockReturnValue({ usuarioId: 1 });
});

describe("CP-21 Acceso a exámenes a través del paciente (NFR-USAB-4)", () => {
  test("CP-21-api-a: el médico obtiene los exámenes de un paciente", async () => {
    mockDb();
    const res = await auth(request(app).get("/examenes/paciente/7"));
    expect(res.status).toBe(200);
    expect(res.body[0].paciente_id).toBe(7);
  });

  test("CP-21-api-b: un paciente no ve los exámenes de otro paciente (403)", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 5 });
    mockDb({ roles: ["paciente"], pacienteDelUsuario: 99 });
    const res = await auth(request(app).get("/examenes/paciente/100"));
    expect(res.status).toBe(403);
  });

  test("CP-21-api-c: sin token responde 401", async () => {
    mockDb();
    const res = await request(app).get("/examenes/paciente/7");
    expect(res.status).toBe(401);
  });
});

describe("CP-28 Edición de exámenes (RF-3.2)", () => {
  test("CP-28: el médico edita un examen y queda en auditoría", async () => {
    mockDb();
    const res = await auth(request(app).put("/examenes/1")).send({
      diagnosis: "Control",
    });
    expect(res.status).toBe(200);
    const aud = pool.query.mock.calls.find(([sql]) =>
      /INSERT INTO auditoria/i.test(sql),
    );
    expect(aud[1][1]).toMatch(/EXAMENES_ACTUALIZAR/);
  });
});

describe("CP-23 Eliminación de exámenes (RF-3.3)", () => {
  test("CP-23a: un paciente no puede eliminar exámenes (403)", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 5 });
    mockDb({ roles: ["paciente"] });
    const res = await auth(request(app).delete("/examenes/1"));
    expect(res.status).toBe(403);
  });

  // DEF-08: el DELETE solo admite rol admin
  test.failing(
    "CP-23b: el médico puede eliminar un examen (RF-3.3)",
    async () => {
      mockDb({ roles: ["medico"] });
      const res = await auth(request(app).delete("/examenes/1"));
      expect(res.status).toBe(200);
    },
  );

  // DEF-08: la ruta ejecuta DELETE FROM (borrado físico)
  test.failing(
    "CP-23c: la eliminación es lógica, no física (RF-3.3)",
    async () => {
      mockDb({ roles: ["admin"] });
      await auth(request(app).delete("/examenes/1"));
      expect(sqls().some((s) => /DELETE FROM examen_medico/i.test(s))).toBe(
        false,
      );
    },
  );
});
