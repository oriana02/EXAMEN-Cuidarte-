jest.mock("../../src/db", () => ({
  pool: { query: jest.fn(), end: jest.fn() },
}));
jest.mock("jsonwebtoken", () => ({ verify: jest.fn() }));

const request = require("supertest");
const express = require("express");
const { pool } = require("../../src/db");
const jwt = require("jsonwebtoken");
const pacientesRoutes = require("../../src/routes/pacientes");

const app = express();
app.use(express.json());
app.use("/pacientes", pacientesRoutes);

const RUT = "16.789.456-9";
const FILA_PACIENTE = {
  id: 7,
  rut: "16789456-9",
  primer_nombre: "Ana",
  apellido_paterno: "Soto",
  email: "ana@test.com",
  alergias: "Penicilina",
  enfermedades_cronicas: "Hipertensión",
  usuario_id: 5,
  nombre_usuario: "paciente01",
};

// El mock responde según el SQL, no según el orden de las llamadas
function mockDb({ roles = ["medico"], paciente = FILA_PACIENTE } = {}) {
  pool.query.mockImplementation(async (sql) => {
    if (/FROM usuario_roles/i.test(sql))
      return { rows: roles.map((nombre) => ({ nombre })) };
    if (/UPDATE pacientes/i.test(sql)) return { rows: [{ ...FILA_PACIENTE }] };
    if (/FROM pacientes/i.test(sql))
      return { rows: paciente ? [paciente] : [] };
    return { rows: [] };
  });
}

const buscar = (rut, conToken = true) => {
  const r = request(app).get(
    `/pacientes/buscar/rut/${encodeURIComponent(rut)}`,
  );
  return conToken ? r.set("Authorization", "Bearer fake-token") : r;
};

afterAll(async () => await pool.end());
beforeEach(() => jest.clearAllMocks());

describe("CP-19 Búsqueda de pacientes (RF-2.2)", () => {
  test("CP-19a: médico busca un RUT registrado y obtiene al paciente", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 1 });
    mockDb();
    const res = await buscar(RUT);
    expect(res.status).toBe(200);
    expect(res.body.rut).toBe("16789456-9");
  });

  test("CP-19b: RUT inexistente responde 404 controlado, sin error 500", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 1 });
    mockDb({ paciente: null });
    const res = await buscar("11.111.111-1");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("No encontrado");
  });

  // Corregido en v2 (DEF-04 parcial): la ruta ahora valida el rol médico/admin
  test("CP-19c (RB-1, NFR-SEG-4): un paciente no puede usar la búsqueda (403)", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 5 });
    mockDb({ roles: ["paciente"] });
    const res = await buscar(RUT);
    expect(res.status).toBe(403);
  });

  // Corregido en v2 (DEF-04 parcial): la ruta ahora exige token
  test("CP-19d (NFR-SEG-4): sin token la búsqueda responde 401", async () => {
    mockDb();
    const res = await buscar(RUT, false);
    expect(res.status).toBe(401);
  });

  test("CP-19e (NFR-SEG-5): la entrada maliciosa viaja como parámetro, no en el SQL", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 1 });
    mockDb({ paciente: null });
    const res = await buscar("' OR '1'='1' --");
    expect(res.status).toBeLessThan(500);
    pool.query.mock.calls
      .filter(([sql]) => /FROM pacientes/i.test(sql))
      .forEach(([sql]) => expect(sql).not.toContain("OR '1'='1'"));
  });

  // DEF-04b: la ruta devuelve p.* completo (principio de minimización, Ley 21.719); persiste en v2
  test.failing(
    "CP-19g (Ley 21.719): la búsqueda no expone datos clínicos",
    async () => {
      jwt.verify.mockReturnValue({ usuarioId: 1 });
      mockDb();
      const res = await buscar(RUT);
      expect(res.body).not.toHaveProperty("enfermedades_cronicas");
      expect(res.body).not.toHaveProperty("alergias");
    },
  );
});

describe("CP-09b Paciente solo lectura (RB-1)", () => {
  // DEF-05: PUT /pacientes/:id permite al paciente editar su propia ficha; persiste en v2
  test.failing(
    "CP-09b: un paciente no puede modificar su ficha (403)",
    async () => {
      jwt.verify.mockReturnValue({ usuarioId: 5 });
      mockDb({ roles: ["paciente"] });
      const res = await request(app)
        .put("/pacientes/7")
        .set("Authorization", "Bearer fake-token")
        .send({ telefono: "+56911112222" });
      expect(res.status).toBe(403);
    },
  );
});
