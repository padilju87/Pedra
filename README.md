# Motel Pedra — Proyecto Completo para AWS (Node.js + PostgreSQL / Amazon RDS)

Sitio web oficial mobile-first en modo oscuro para **Motel Pedra** (Av. Tecnológico 902, Col. Ojocaliente, C.P. 20263, Aguascalientes, Ags.) con **sincronización en tiempo real vía SSE + REST**, **historial de promociones**, **cambio/recuperación de PIN** y **fidelización 100% anónima (cero datos personales)** conectado nativamente a **PostgreSQL en AWS (Amazon RDS, Aurora o Docker en EC2)**.

## Estructura del proyecto

- `index.html`: Interfaz web completa (Tailwind CSS CDN, Lucide Icons, JavaScript Vanilla).
- `server.ts`: Servidor Express + Vite (producción en puerto `3000`, `GET /api/health` y SSE `/api/stream`).
- `lib/db-store.mjs`: Adaptador PostgreSQL (`pg`) con consultas parametrizadas, soporte SSL oficial de AWS RDS y respaldo local en `.data/`.
- `db/schema.sql`: Esquema SQL de las 4 tablas (`motel_state`, `promotions_history`, `admin_auth`, `loyalty_passes`).
- `Dockerfile` y `.dockerignore`: Contenedor Node 22 Alpine con certificado oficial de Amazon RDS (`/etc/ssl/certs/aws-rds-global-bundle.pem`).
- `docker-compose.yml` y `aws/ec2-setup.sh`: Despliegue completo en **Amazon EC2** (App + PostgreSQL 16 en un comando).
- `apprunner.yaml`: Configuración directa para **AWS App Runner**.
- `src/assets/images/`: Fotografías de fachada, cocheras privadas y habitaciones/suites.

---

## Opción 1: Montarlo en Amazon EC2 con PostgreSQL incluido (Más rápida)

1. Crea una instancia **EC2** (Amazon Linux 2023 o Ubuntu 24.04) abriendo en el **Security Group** los puertos `22` (SSH), `80`/`443` (si pones Nginx/Caddy con dominio) y `3000` (o prueba directa).
2. Sube el proyecto a la instancia (por `git clone` o descomprimiendo `motel-pedra-proyecto.zip`) y ejecuta:
   ```bash
   bash aws/ec2-setup.sh
   docker compose up -d --build
   ```
3. Esto instala Docker Compose, genera un `.env` con contraseñas seguras aleatorias, crea la base PostgreSQL 16 con volumen persistente (`pgdata`), ejecuta `db/schema.sql` y levanta el sitio en el puerto `3000`.

---

## Opción 2: AWS App Runner / Amazon ECS Fargate + Amazon RDS (PostgreSQL Administrado)

1. **Crea la base de datos en Amazon RDS:**
   - En la consola de AWS ve a **RDS -> Create database -> PostgreSQL** (capa gratuita *Free tier* disponible con `db.t3.micro` o `db.t4g.micro`).
   - Copia el **Endpoint**, usuario y contraseña para armar tu URL:
     `postgres://USUARIO:CONTRASENA@TU-ENDPOINT.rds.amazonaws.com:5432/motel_pedra?sslmode=require`
   - Asegúrate de que el Security Group de RDS permita tráfico TCP en el puerto `5432` desde tu servicio App Runner (con VPC Connector) o ECS.
2. **Despliega la aplicación:**
   - **Con AWS App Runner:** Conecta tu repositorio (usa `apprunner.yaml`) o sube la imagen Docker a **Amazon ECR** (`docker build -t motel-pedra .`).
   - Configura las variables de entorno en App Runner / ECS Task Definition:
     - `NODE_ENV=production`
     - `PORT=3000`
     - `DATABASE_URL=<tu cadena de conexión de Amazon RDS>`
     - `SESSION_SECRET=<cadena aleatoria larga>`
     - *(Opcional)* `ADMIN_PIN` y `ADMIN_RECOVERY_CODE`
   - Configura el Health Check apuntando a `GET /api/health` (puerto `3000`).
3. Al iniciar por primera vez, `server.ts` verifica y crea automáticamente las tablas de `db/schema.sql`.

---

## Administración, Recuperación de PIN y Fidelización Anónima

- **Primer ingreso:** Si no fijas `ADMIN_PIN` en tus variables de entorno, al abrir **"Acceso Administración"** el panel pedirá crear tu PIN y entregará una **clave de recuperación única (`PEDRA-XXXX-XXXX`)** para restablecerlo en caso de olvido.
- **Dentro del panel:** Puedes gestionar disponibilidad, publicar promociones (guardando historial en `promotions_history`), sellar/canjear códigos anónimos (`PDR-XXXX-XXXX`) y cambiar el PIN o regenerar tu clave de respaldo en la pestaña **Seguridad**.
- **Privacidad total en Fidelización:** No solicita ni guarda nombre, teléfono, correo, placas ni IP; en PostgreSQL solo persiste el hash SHA-256 del código y los contadores de visitas/canjes.
