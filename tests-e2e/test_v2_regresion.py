import os
import random
import time
import pytest
import requests
import re
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC
from conftest import BASE_URL, hacer_login, esperar, esperar_texto, capturar

API_URL = os.getenv("API_URL", "http://localhost:4445")
ADMIN = (os.getenv("ADMIN_USER", "admin"), os.getenv("ADMIN_PASS", "admin"))
MEDICO = (os.getenv("MEDICO_USER", "medico"), os.getenv("MEDICO_PASS", "medico"))
PACIENTE = (os.getenv("PACIENTE_USER", "paciente"), os.getenv("PACIENTE_PASS", "paciente"))
PDF = b"%PDF-1.4\n% documento sintetico de prueba\n%%EOF\n"


# ---------- Datos de prueba por API ----------
def dv_rut(cuerpo):
    suma, mult = 0, 2
    for d in reversed(str(cuerpo)):
        suma += int(d) * mult
        mult = mult + 1 if mult < 7 else 2
    r = 11 - suma % 11
    return "0" if r == 11 else "K" if r == 10 else str(r)


def rut_nuevo():
    cuerpo = random.randint(10_000_000, 24_999_999)
    return f"{cuerpo:,}".replace(",", ".") + "-" + dv_rut(cuerpo)


def api_token(usuario, password):
    r = requests.post(
        f"{API_URL}/autenticacion/login",
        json={"nombre_usuario": usuario, "password": password}, timeout=30,
    )
    r.raise_for_status()
    return r.json()["token"]


def cab(token):
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(scope="module")
def ctx():
    token = api_token(*ADMIN)
    tipo = requests.get(f"{API_URL}/tipo-examen", timeout=30).json()[0]["id"]
    return {"token": token, "tipo": tipo}


def paciente_con_examen(ctx, n_docs=0):
    """Crea un paciente y un examen (con n_docs PDF) por API. Cada test usa el suyo."""
    rut = rut_nuevo()
    r = requests.post(
        f"{API_URL}/pacientes", headers=cab(ctx["token"]), timeout=30,
        json={
            "rut": rut, "primer_nombre": "Prueba", "apellido_paterno": "Automatizada",
            "fecha_nacimiento": "1950-05-20", "sexo": "F",
            "email": f"qa{int(time.time() * 1000)}{random.randint(0, 999)}@test.cl",
        },
    )
    r.raise_for_status()
    paciente_id = r.json()["id"]
    r = requests.post(
        f"{API_URL}/examenes", headers=cab(ctx["token"]), timeout=30,
        json={"tipo_examen_medico_id": ctx["tipo"], "paciente_id": paciente_id,
              "diagnosis": "Examen sintetico v2"},
    )
    r.raise_for_status()
    examen_id = r.json()["id"]
    if n_docs:
        files = [("documentos", (f"doc{i}.pdf", PDF, "application/pdf")) for i in range(n_docs)]
        r = requests.post(
            f"{API_URL}/documentos", headers=cab(ctx["token"]), timeout=60,
            data={"examen_medico_id": examen_id, "paciente_id": paciente_id}, files=files,
        )
        r.raise_for_status()
    return {"rut": rut, "paciente_id": paciente_id, "examen_id": examen_id}


# ---------- Utilidades de interfaz ----------
def entrar_como(driver, cred):
    hacer_login(driver, *cred)
    WebDriverWait(driver, 15).until(EC.url_contains("/home"))


class ErrorDePrueba(Exception):
    """Falla del script, no del sistema. No cuenta como xfail."""


def buscar_paciente(driver, rut):
    driver.get(f"{BASE_URL}/pacientes")
    xp_campo = "//input[@placeholder='Ej: 12.345.678-9']"
    try:
        WebDriverWait(driver, 20).until(EC.element_to_be_clickable((By.XPATH, xp_campo)))
    except TimeoutException:
        capturar(driver, "DIAG_sin_campo_rut")
        print("URL:", driver.current_url)
        print("BODY:", driver.find_element(By.TAG_NAME, "body").text[:400])
        raise
    solo = lambda s: re.sub(r"[^0-9Kk]", "", s or "").upper()
    valor = ""
    for _ in range(6):
        campo = driver.find_element(By.XPATH, xp_campo)
        campo.click()
        campo.send_keys(Keys.CONTROL, "a")
        campo.send_keys(Keys.DELETE)
        campo.send_keys(rut)
        time.sleep(0.7)
        valor = driver.find_element(By.XPATH, xp_campo).get_attribute("value")
        if solo(valor) == solo(rut):
            break
        # Plan B: escribir el valor como lo hace React (con el evento 'input')
        driver.execute_script(
            """const el = arguments[0];
               const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
               set.call(el, arguments[1]);
               el.dispatchEvent(new Event('input', {bubbles: true}));""",
            driver.find_element(By.XPATH, xp_campo), rut)
        time.sleep(0.7)
        valor = driver.find_element(By.XPATH, xp_campo).get_attribute("value")
        if solo(valor) == solo(rut):
            break
        time.sleep(1)
    else:
        capturar(driver, "DIAG_campo_rut_no_retiene")
        raise ErrorDePrueba(f"Campo RUT: esperado '{rut}', valor real '{valor}'")
    boton = WebDriverWait(driver, 10).until(
        EC.element_to_be_clickable((By.XPATH, "//button[normalize-space()='Buscar']"))
    )
    boton.click()


def esperar_filas(driver, timeout=20):
    return WebDriverWait(driver, timeout).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, "tbody tr"))
    )


def input_archivo(driver):
    campo = WebDriverWait(driver, 15).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, "input[type='file']"))
    )
    driver.execute_script("arguments[0].style.display='block'", campo)
    return campo


def abrir_edicion_de_examen(driver, rut):
    buscar_paciente(driver, rut)
    esperar_texto(driver, "Información del Paciente", timeout=20)
    esperar_filas(driver)
    driver.find_element(By.XPATH, "//button[@aria-label='Editar examen']").click()
    esperar_texto(driver, "Documentos del Examen", timeout=20)


# ---------- CP-19: búsqueda de pacientes (RF-2.2) ----------
def test_cp19f_medico_busca_un_paciente_registrado(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, MEDICO)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "Información del Paciente", timeout=20)
    capturar(driver, "v2_cp19f_busqueda_ok")


def test_cp19f_rut_inexistente_muestra_aviso(driver):
    entrar_como(driver, MEDICO)
    rut = rut_nuevo()
    buscar_paciente(driver, rut)
    try:
        esperar_texto(driver, "no se encuentra registrado", timeout=20)
    except TimeoutException:
        campo = driver.find_element(By.XPATH, "//input[@placeholder='Ej: 12.345.678-9']")
        print("VALOR EN EL CAMPO:", repr(campo.get_attribute("value")), "| BUSCADO:", rut)
        raise
    capturar(driver, "v2_cp19f_rut_inexistente")


def test_cp19c_el_backend_bloquea_la_busqueda_del_paciente(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, PACIENTE)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "No autorizado", timeout=20)
    capturar(driver, "v2_cp19c_paciente_bloqueado")
    assert not driver.find_elements(By.XPATH, "//*[contains(text(),'Información del Paciente')]")


@pytest.mark.xfail(
    reason="DEF-16: /pacientes no tiene guard de rol en el router (App.jsx sin cambios, "
           "RequireMedico sin usar); el paciente ve la pantalla de gestión y solo el backend lo frena",
    raises=AssertionError, strict=False,
)
def test_cp19h_el_paciente_no_ve_la_pantalla_de_gestion_de_pacientes(driver):
    entrar_como(driver, PACIENTE)
    driver.get(f"{BASE_URL}/pacientes")
    time.sleep(3)
    capturar(driver, "v2_cp19h_paciente_en_pacientes")
    assert "Gestión de Pacientes" not in driver.find_element(By.TAG_NAME, "body").text


# ---------- CP-21: navegación por paciente (Secc. 2.2, NFR-USAB-4) ----------
def test_cp21a_desde_el_paciente_se_ven_sus_examenes(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, MEDICO)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "Información del Paciente", timeout=20)
    esperar_filas(driver)
    esperar_texto(driver, "Listar Exámenes")
    capturar(driver, "v2_cp21a_examenes_del_paciente")


@pytest.mark.xfail(
    reason="DEF-11: /examenes sigue ofreciendo 'Nuevo Examen' sin pasar por un paciente "
           "(App.jsx y ExamenesList sin cambios)",
    raises=AssertionError, strict=False,
)
def test_cp21b_examenes_no_permite_crear_sin_paciente(driver):
    entrar_como(driver, MEDICO)
    driver.get(f"{BASE_URL}/examenes")
    esperar_texto(driver, "Listar Exámenes", timeout=20)
    capturar(driver, "v2_cp21b_examenes_directo")
    assert not driver.find_elements(By.XPATH, "//button[@role='tab'][contains(., 'Nuevo Examen')]")


# ---------- CP-20: documentos (Secc. 2.2, RF-4.3) ----------
def test_cp20_subir_un_pdf_desde_el_flujo_del_paciente(driver, ctx, tmp_path):
    datos = paciente_con_examen(ctx)
    pdf = tmp_path / "resultado.pdf"
    pdf.write_bytes(PDF)
    entrar_como(driver, MEDICO)
    abrir_edicion_de_examen(driver, datos["rut"])
    input_archivo(driver).send_keys(str(pdf))
    esperar_texto(driver, "Documentos subidos exitosamente", timeout=30)
    esperar_texto(driver, "Documentos subidos (1)", timeout=20)
    capturar(driver, "v2_cp20_subida_un_pdf")


def test_cp20f_subir_varios_pdf_a_la_vez(driver, ctx, tmp_path):
    datos = paciente_con_examen(ctx)
    rutas = []
    for i in range(2):
        p = tmp_path / f"resultado{i}.pdf"
        p.write_bytes(PDF)
        rutas.append(str(p))
    entrar_como(driver, MEDICO)
    abrir_edicion_de_examen(driver, datos["rut"])
    input_archivo(driver).send_keys("\n".join(rutas))
    esperar_texto(driver, "Documentos subidos (2)", timeout=30)
    capturar(driver, "v2_cp20f_subida_multiple")


@pytest.mark.xfail(
    reason="DEF-06: el formulario solo admite PDF; RF-4.3 exige también DOC y PPT",
    raises=AssertionError, strict=False,
)
def test_cp20b_la_interfaz_admite_doc_y_ppt(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, MEDICO)
    abrir_edicion_de_examen(driver, datos["rut"])
    aceptados = input_archivo(driver).get_attribute("accept") or ""
    assert ".doc" in aceptados and ".ppt" in aceptados, f"accept actual: {aceptados}"


@pytest.mark.xfail(
    reason="DEF-15 (regresión v2): se quitó JPG y PNG; RF-4.3 los exige",
    raises=AssertionError, strict=False,
)
def test_cp20j_la_interfaz_admite_jpg_y_png(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, MEDICO)
    abrir_edicion_de_examen(driver, datos["rut"])
    aceptados = input_archivo(driver).get_attribute("accept") or ""
    assert (".jpg" in aceptados or ".jpeg" in aceptados) and ".png" in aceptados, \
        f"accept actual: {aceptados}"


def test_cp30_la_lista_de_examenes_muestra_la_cantidad_de_documentos(driver, ctx):
    datos = paciente_con_examen(ctx, n_docs=2)
    entrar_como(driver, MEDICO)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "Información del Paciente", timeout=20)
    esperar_filas(driver)
    esperar_texto(driver, "2 documentos", timeout=15)
    capturar(driver, "v2_cp30_columna_documentos")


# ---------- CP-23: eliminación de exámenes (RF-3.3) ----------
def test_cp23_admin_eliminar_pide_confirmacion_y_cancelar_no_elimina(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, ADMIN)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "Información del Paciente", timeout=20)
    esperar_filas(driver)
    driver.find_element(By.XPATH, "//button[@aria-label='Eliminar examen']").click()
    esperar_texto(driver, "Confirmar eliminación")
    capturar(driver, "v2_cp23_confirmacion")
    driver.find_element(By.XPATH, "//button[normalize-space()='Cancelar']").click()
    r = requests.get(f"{API_URL}/examenes/{datos['examen_id']}", headers=cab(ctx["token"]), timeout=30)
    assert r.status_code == 200


@pytest.mark.xfail(
    reason="DEF-08: el ícono Eliminar solo existe para admin; RF-3.3 lo asigna al médico",
    raises=AssertionError, strict=False,
)
def test_cp23_el_medico_puede_eliminar_un_examen(driver, ctx):
    datos = paciente_con_examen(ctx)
    entrar_como(driver, MEDICO)
    buscar_paciente(driver, datos["rut"])
    esperar_texto(driver, "Información del Paciente", timeout=20)
    esperar_filas(driver)
    capturar(driver, "v2_cp23_vista_medico")
    assert driver.find_elements(By.XPATH, "//button[@aria-label='Eliminar examen']")