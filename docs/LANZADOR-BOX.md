# Lanzador del box: `scripts/run-mcp-box.sh`

En el box de KitMaq el conector de MercadoLibre corre **siempre la última `main` del repo** (OK de Agustín, 01/12/2026). Lo único local son las credenciales: `.env.local` (o el archivo de `ML_ENV_FILE`), que está gitignoreado.

La config del conector apunta a este script, una vez por sesión de agente:

```json
{ "command": "bash", "args": ["/home/box/mcp/mercadolibre-mcp/scripts/run-mcp-box.sh"] }
```

## Qué hace al arrancar

1. Carga `ML_ENV_FILE` (por defecto `<repo>/.env.local`) y la exporta como `ML_ENV_FILE`, igual que antes. Si el archivo no existe, sale con código 1.
2. Toma un lock (`.launcher/lock`, con `flock`) para que varias sesiones que arrancan juntas no se pisen.
3. `git fetch origin main` y `git reset --hard origin/main`. Los archivos ignorados (`.env.local`, `dist/`, `node_modules/`) no se tocan.
4. Si el commit de `dist/.build-commit` no es el actual, o falta `dist/`:
   - si cambió `package-lock.json`, corre `npm ci` en un directorio temporal y cambia `node_modules/` por rename (la anterior queda en `node_modules-prev/`);
   - corre `npm run build -- --outDir .tmp-dist-<pid>` y cambia `dist/` por rename (el anterior queda en `dist-prev/`).
5. Suelta el lock y hace `exec node dist/index.js`.

`KITMAQ_ESCRITURAS_MOTOR` no cambia: si está en `.env.local` o en el entorno, llega al server tal cual.

## Si algo falla

El conector arranca igual, con el último `dist/` bueno. Avisa por **stderr**, nunca por stdout, porque stdout es el canal MCP. git y npm corren con stdout redirigido a stderr y stdin desde `/dev/null`.

| Falla | Qué pasa |
|---|---|
| `git fetch` (sin red, GitHub caído) | Sigue con el commit y el `dist/` que hay. |
| `npm ci` o `npm run build` | Sigue con el `dist/` anterior. Anota el commit en `.launcher/build-failed` y no lo reintenta en cada sesión. Para reintentar, borrá ese archivo. |
| Cambios a mano en archivos del repo | No actualiza. Guarda el diff en `.launcher/cambios-locales-<fecha>.patch`. La regla es que no haya código local. |
| Otra sesión tiene el lock más de `ML_MCP_LOCK_WAIT` s | Sigue con el `dist/` que hay. |
| Un commit sin `scripts/run-mcp-box.sh` | No se mueve: moverse a ese commit borraría el lanzador. |

## Variables

| Variable | Default | Uso |
|---|---|---|
| `ML_ENV_FILE` | `<repo>/.env.local` | Credenciales de ML. |
| `ML_MCP_AUTOUPDATE` | `1` | `0` desactiva la actualización y el build: corre el `dist/` que hay. |
| `ML_MCP_PIN` | — | Commit fijo en vez de `origin/main` (rollback). |
| `ML_MCP_BRANCH` | `main` | Rama a seguir. |
| `ML_MCP_GITHUB_TOKEN` | — | Opcional: hoy el repo es público y el fetch va sin auth. Si se usa, va **solo** en `.env.local`. git lo recibe por `GIT_CONFIG_*` del entorno (`http.extraHeader`), nunca en argv, `.git/config`, la URL remota ni los logs, y no llega al server. |
| `ML_MCP_LOCK_WAIT` | `300` | Segundos de espera del lock. |
| `ML_MCP_FETCH_TIMEOUT` / `ML_MCP_NPM_TIMEOUT` / `ML_MCP_BUILD_TIMEOUT` | `60` / `600` / `300` | Timeouts en segundos. |

Las variables se pueden poner en `.env.local`, porque se cargan antes de actualizar.

## Rollback

- **Fijar un commit:** agregá `ML_MCP_PIN=<sha>` a `.env.local`. La próxima sesión hace reset a ese commit y lo compila. Solo se aceptan commits que traen este lanzador. Para volver a `main`, borrá la línea.
- **Congelar lo que hay:** agregá `ML_MCP_AUTOUPDATE=0` a `.env.local`.
- **Volver al `dist/` anterior ya compilado:** con `ML_MCP_AUTOUPDATE=0`, corré `mv dist dist-roto && mv dist-prev dist`.

Las sesiones que ya están corriendo no cambian. Cada sesión nueva arranca con lo que haya en ese momento.
