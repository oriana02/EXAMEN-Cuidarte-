jest.mock("../../src/db", () => ({
  pool: { query: jest.fn(), end: jest.fn() },
}));
jest.mock("jsonwebtoken", () => ({ verify: jest.fn() }));

const crypto = require("crypto");
const request = require("supertest");
const express = require("express");
const { pool } = require("../../src/db");
const jwt = require("jsonwebtoken");
const documentosRoutes = require("../../src/routes/documentos");

const app = express();
app.use("/documentos", documentosRoutes);

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const pdf = (n = "examen.pdf") => ({
  nombre: n,
  tipo: "application/pdf",
  buffer: Buffer.from("%PDF-1.4 contenido sintetico " + n),
});

function mockDb({ roles = ["medico"], doc = null } = {}) {
  pool.query.mockImplementation(async (sql, params) => {
    if (/FROM usuario_roles/i.test(sql))
      return { rows: roles.map((nombre) => ({ nombre })) };
    if (/INSERT INTO documentos_examen/i.test(sql))
      return {
        rows: [{ id: 1, nombre_archivo: params[3], created_at: new Date() }],
      };
    if (/FROM documentos_examen de/i.test(sql))
      return { rows: doc ? [doc] : [] };
    return { rows: [] };
  });
}

// En la v2 el campo multipart se llama "documentos" (hasta 10 archivos)
const subir = (archivos, token = "fake-token") => {
  let r = request(app).post("/documentos");
  if (token) r = r.set("Authorization", `Bearer ${token}`);
  r = r.field("examen_medico_id", "1").field("paciente_id", "2");
  archivos.forEach((a) => {
    r = r.attach("documentos", a.buffer, {
      filename: a.nombre,
      contentType: a.tipo,
    });
  });
  return r;
};
const binario = (res, cb) => {
  const partes = [];
  res.on("data", (c) => partes.push(c));
  res.on("end", () => cb(null, Buffer.concat(partes)));
};
const inserts = () =>
  pool.query.mock.calls.filter(([sql]) =>
    /INSERT INTO documentos_examen/i.test(sql),
  );
const auditorias = () =>
  pool.query.mock.calls.filter(([sql]) => /INSERT INTO auditoria/i.test(sql));

afterAll(async () => await pool.end());
beforeEach(() => {
  jest.clearAllMocks();
  jwt.verify.mockReturnValue({ usuarioId: 1 });
});

describe("CP-20 Carga de documentos (Secc. 2.2, RF-4.3, RF-4.4)", () => {
  test("CP-20a-bis: dos solicitudes sucesivas dejan 2 documentos en el mismo examen", async () => {
    mockDb();
    const r1 = await subir([pdf("a.pdf")]);
    const r2 = await subir([pdf("b.pdf")]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(inserts().map(([, p]) => p[0])).toEqual(["1", "1"]); // mismo examen_medico_id
  });

  // Corregido en v2 (DEF-06 parcial): la ruta usa upload.array("documentos", 10)
  test("CP-20a: dos archivos en una misma solicitud se guardan (Secc. 2.2 v2.0)", async () => {
    mockDb();
    const res = await subir([pdf("a.pdf"), pdf("b.pdf")]);
    expect(res.status).toBe(201);
    expect(inserts()).toHaveLength(2);
  });

  test("CP-20h: hasta 10 archivos en una misma solicitud se guardan", async () => {
    mockDb();
    const diez = Array.from({ length: 10 }, (_, i) => pdf(`doc${i}.pdf`));
    const res = await subir(diez);
    expect(res.status).toBe(201);
    expect(inserts()).toHaveLength(10);
  });

  test("CP-20i: 11 archivos superan el límite y no se guarda ninguno", async () => {
    mockDb();
    const once = Array.from({ length: 11 }, (_, i) => pdf(`doc${i}.pdf`));
    const res = await subir(once);
    expect(res.status).not.toBe(201);
    expect(inserts()).toHaveLength(0);
  });

  test("CP-20b: acepta PDF", async () => {
    mockDb();
    const res = await subir([
      {
        nombre: "a.pdf",
        tipo: "application/pdf",
        buffer: Buffer.from("contenido"),
      },
    ]);
    expect(res.status).toBe(201);
  });

  // DEF-15 (regresión v2): el filtro solo acepta PDF; RF-4.3 exige también JPG y PNG
  [
    ["JPG", "image/jpeg", "a.jpg"],
    ["PNG", "image/png", "a.png"],
  ].forEach(([n, tipo, archivo]) => {
    test.failing(`CP-20b: acepta ${n} (RF-4.3)`, async () => {
      mockDb();
      const res = await subir([
        { nombre: archivo, tipo, buffer: Buffer.from("contenido") },
      ]);
      expect(res.status).toBe(201);
    });
  });

  // DEF-06: RF-4.3 exige también DOC y PPT (persiste en v2)
  const noSoportados = [
    ["DOC", "application/msword", "a.doc"],
    [
      "DOCX",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "a.docx",
    ],
    ["PPT", "application/vnd.ms-powerpoint", "a.ppt"],
    [
      "PPTX",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "a.pptx",
    ],
  ];
  noSoportados.forEach(([n, tipo, archivo]) => {
    test.failing(`CP-20b: acepta ${n} (RF-4.3)`, async () => {
      mockDb();
      const res = await subir([
        { nombre: archivo, tipo, buffer: Buffer.from("contenido") },
      ]);
      expect(res.status).toBe(201);
    });
  });

  const maliciosos = [
    {
      nombre: "malware.exe",
      tipo: "application/x-msdownload",
      buffer: Buffer.from("MZ\x90\x00"),
    },
    {
      nombre: "script.js",
      tipo: "application/javascript",
      buffer: Buffer.from("alert(1)"),
    },
  ];
  maliciosos.forEach((a) => {
    test(`CP-20c: rechaza ${a.nombre} y no lo guarda`, async () => {
      mockDb();
      const res = await subir([a]);
      expect(res.status).not.toBe(201);
      expect(inserts()).toHaveLength(0);
    });
    // DEF-09: el error de multer llega al handler por defecto de Express (500 con HTML)
    test.failing(
      `CP-20c: ${a.nombre} responde 400 controlado (SEG-03)`,
      async () => {
        mockDb();
        const res = await subir([a]);
        expect(res.status).toBe(400);
      },
    );
  });

  // DEF-09b: el filtro confía en el Content-Type que declara el cliente
  test.failing(
    "CP-20c: un .exe disfrazado de PDF (MIME falso) es rechazado",
    async () => {
      mockDb();
      const res = await subir([
        {
          nombre: "malware.exe",
          tipo: "application/pdf",
          buffer: Buffer.from("MZ\x90\x00"),
        },
      ]);
      expect(res.status).not.toBe(201);
      expect(inserts()).toHaveLength(0);
    },
  );

  test("CP-20c: rechaza archivos de más de 10 MB y no los guarda", async () => {
    mockDb();
    const grande = {
      nombre: "grande.pdf",
      tipo: "application/pdf",
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    };
    const res = await subir([grande]);
    expect(res.status).not.toBe(201);
    expect(inserts()).toHaveLength(0);
  });

  test("CP-20d: lo que se guarda es idéntico al archivo subido (SHA-256)", async () => {
    mockDb();
    const a = pdf("integridad.pdf");
    await subir([a]);
    const [, params] = inserts()[0];
    expect(sha256(params[2])).toBe(sha256(a.buffer));
  });

  test("CP-20d: la descarga entrega el mismo contenido y nombre", async () => {
    const original = Buffer.from("%PDF-1.4 contenido original");
    mockDb({
      doc: {
        id: 1,
        examen_medico_id: 1,
        nombre_archivo: "examen.pdf",
        documento: original,
        usuario_id: 9,
      },
    });
    const res = await request(app)
      .get("/documentos/1")
      .set("Authorization", "Bearer fake-token")
      .buffer(true)
      .parse(binario);
    expect(res.status).toBe(200);
    expect(sha256(res.body)).toBe(sha256(original));
    expect(res.headers["content-disposition"]).toContain("examen.pdf");
  });
});

describe("CP-24 Auditoría y control de acceso en documentos (RF-5.1, RB-1)", () => {
  test("CP-24a: subir un documento registra auditoría", async () => {
    mockDb();
    await subir([pdf()]);
    expect(auditorias().some(([, p]) => /DOCUMENTOS_CREAR/.test(p[1]))).toBe(
      true,
    );
  });

  // DEF-07: GET /documentos/:id no inserta en auditoria (persiste en v2)
  test.failing(
    "CP-24b: descargar un documento registra auditoría (RF-5.1)",
    async () => {
      mockDb({
        doc: {
          id: 1,
          examen_medico_id: 1,
          nombre_archivo: "examen.pdf",
          documento: Buffer.from("x"),
          usuario_id: 9,
        },
      });
      await request(app)
        .get("/documentos/1")
        .set("Authorization", "Bearer fake-token");
      expect(auditorias().length).toBeGreaterThan(0);
    },
  );

  test("CP-24c: un paciente no descarga documentos de otro paciente (403)", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 5 });
    mockDb({
      roles: ["paciente"],
      doc: {
        id: 1,
        examen_medico_id: 1,
        nombre_archivo: "x.pdf",
        documento: Buffer.from("x"),
        usuario_id: 99,
      },
    });
    const res = await request(app)
      .get("/documentos/1")
      .set("Authorization", "Bearer fake-token");
    expect(res.status).toBe(403);
  });

  test("CP-24d: descargar sin token responde 401", async () => {
    mockDb();
    const res = await request(app).get("/documentos/1");
    expect(res.status).toBe(401);
  });

  test("CP-24e: un paciente no puede subir documentos (403)", async () => {
    jwt.verify.mockReturnValue({ usuarioId: 5 });
    mockDb({ roles: ["paciente"] });
    const res = await subir([pdf()]);
    expect(res.status).toBe(403);
  });
});
