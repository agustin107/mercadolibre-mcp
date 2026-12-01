#!/usr/bin/env bash
# Lanzador del conector de MercadoLibre en el box de KitMaq.
#
# Corre siempre la última main del repo (regla de Agustín, 01/12/2026: "que el
# conector de ML corra siempre lo último del repo"). Mismo criterio que
# kitmaq/bin/run_repo.sh: el código sale del repo; lo local son solo
# credenciales (.env.local / ML_ENV_FILE, gitignoreados).
#
# Al arrancar:
#   1. Carga ML_ENV_FILE (default: <repo>/.env.local), igual que antes.
#   2. Bajo flock: git fetch origin main y reset --hard a origin/main (o a
#      ML_MCP_PIN). Los archivos ignorados (.env.local, dist, node_modules) no
#      se tocan.
#   3. Si el commit no coincide con el de dist/ (o falta dist): npm ci si cambió
#      package-lock.json y npm run build, ambos en directorios temporales que se
#      cambian por rename, para no dejar dist/ ni node_modules/ a medias.
#   4. exec node dist/index.js.
#
# Si el fetch, el reset, npm ci o el build fallan, avisa por stderr y sigue con
# el último dist/ bueno. stdout es el canal MCP (stdio): este script no escribe
# NADA en stdout, y git/npm corren con stdout→stderr y stdin desde /dev/null.
#
# Variables:
#   ML_ENV_FILE           archivo de credenciales (default <repo>/.env.local).
#   ML_MCP_AUTOUPDATE=0   no actualiza ni compila: corre el dist/ que haya.
#   ML_MCP_PIN=<commit>   fija ese commit en vez de origin/main (rollback).
#   ML_MCP_BRANCH         rama a seguir (default main).
#   ML_MCP_GITHUB_TOKEN   opcional (el repo es público). Va a git solo por
#                         GIT_CONFIG_* del entorno (http.extraHeader): nunca en
#                         argv, .git/config, la URL remota ni los logs.
#   ML_MCP_LOCK_WAIT      segundos esperando el lock (default 300).
#   ML_MCP_FETCH_TIMEOUT / ML_MCP_NPM_TIMEOUT / ML_MCP_BUILD_TIMEOUT  (60/600/300).
#
# Todo el cuerpo está dentro de main(): bash lo parsea entero antes de correr,
# así el reset puede reemplazar este mismo archivo sin romper la corrida actual.

main() {
  set -uo pipefail
  local ROOT ENV_FILE
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  ENV_FILE="${ML_ENV_FILE:-$ROOT/.env.local}"

  if [[ -f "$ENV_FILE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
  else
    log "missing $ENV_FILE"
    exit 1
  fi
  export ML_ENV_FILE="$ENV_FILE"

  if [[ "${ML_MCP_AUTOUPDATE:-1}" == "0" ]]; then
    log "autoupdate apagado (ML_MCP_AUTOUPDATE=0): corro el dist/ que hay"
  elif command -v git >/dev/null 2>&1 && [[ -d "$ROOT/.git" ]]; then
    update_locked "$ROOT" </dev/null 1>&2
  else
    log "aviso: $ROOT no es un clon git; no actualizo"
  fi
  unset ML_MCP_GITHUB_TOKEN

  log "boot root=$ROOT commit=$(build_commit "$ROOT") access_len=$(len ML_ACCESS_TOKEN) refresh_len=$(len ML_REFRESH_TOKEN) user=${ML_USER_ID:-none} site=${ML_SITE_ID:-none}"
  if [[ ! -f "$ROOT/dist/index.js" ]]; then
    log "dist missing"
    exit 1
  fi
  exec node "$ROOT/dist/index.js"
}

log() { echo "[ml-mcp] $*" >&2; }

# Largo de una variable (nunca su valor), aunque no esté definida.
len() { local v="${!1:-}"; echo "${#v}"; }

build_commit() {
  local f="$1/dist/.build-commit"
  if [[ -f "$f" ]]; then head -c 12 "$f"; else echo "desconocido"; fi
}

# Toma el lock en un fd propio y lo suelta antes del exec de node (si no, el
# lock quedaría tomado mientras viva el server y trabaría a las otras sesiones).
update_locked() {
  local root="$1" state="$1/.launcher" rc=0
  mkdir -p "$state" || { log "aviso: no puedo crear $state; no actualizo"; return 0; }
  exec 9>"$state/lock" || { log "aviso: no puedo abrir el lock; no actualizo"; return 0; }
  if flock -w "${ML_MCP_LOCK_WAIT:-300}" 9; then
    ( update "$root" "$state" ) || rc=$?
    [[ $rc -eq 0 ]] || log "aviso: la actualización falló (rc=$rc); sigo con el último dist bueno"
  else
    log "aviso: otra sesión tiene el lock hace más de ${ML_MCP_LOCK_WAIT:-300}s; sigo con el dist que hay"
  fi
  exec 9>&-
  return 0
}

with_git_auth() {
  # El token, si hay, va solo por variables de entorno de este comando.
  if [[ -n "${ML_MCP_GITHUB_TOKEN:-}" ]]; then
    local n="${GIT_CONFIG_COUNT:-0}" hdr
    hdr="Authorization: Basic $(printf 'x-access-token:%s' "$ML_MCP_GITHUB_TOKEN" | base64 -w0)"
    env "GIT_CONFIG_COUNT=$((n + 1))" "GIT_CONFIG_KEY_$n=http.https://github.com/.extraheader" \
      "GIT_CONFIG_VALUE_$n=$hdr" "$@"
  else
    "$@"
  fi
}

update() {
  local root="$1" state="$2" branch="${ML_MCP_BRANCH:-main}" target old new
  export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false
  cd "$root" || return 10

  if git remote get-url origin 2>/dev/null | grep -q '://[^/]*@'; then
    log "aviso: la URL de origin trae credenciales embebidas; sacalas (git remote set-url origin https://github.com/...)"
  fi

  old="$(git rev-parse --verify -q HEAD)" || old=""

  if ! with_git_auth timeout "${ML_MCP_FETCH_TIMEOUT:-60}" git fetch --quiet origin "$branch" 2>&1 \
      | sed -E 's/(Authorization:).*/\1 ***/' >&2; then
    log "aviso: git fetch origin $branch falló; sigo con el commit local ${old:0:12}"
  fi

  if [[ -n "${ML_MCP_PIN:-}" ]]; then
    target="$(git rev-parse --verify -q "${ML_MCP_PIN}^{commit}")" || {
      log "aviso: ML_MCP_PIN=$ML_MCP_PIN no existe en el clon; no muevo el código"
      target="$old"
    }
    [[ -z "$target" || "$target" == "$old" ]] || log "pin: fijo $ML_MCP_PIN"
  else
    target="$(git rev-parse --verify -q "refs/remotes/origin/$branch^{commit}")" || target="$old"
  fi

  if [[ -n "$target" && "$target" != "$old" ]] && ! git cat-file -e "$target:scripts/run-mcp-box.sh" 2>/dev/null; then
    log "aviso: ${target:0:12} no trae scripts/run-mcp-box.sh (moverme ahí borraría este lanzador); no muevo el código"
    target="$old"
  fi

  if [[ -n "$target" && "$target" != "$old" ]]; then
    if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
      git diff HEAD >"$state/cambios-locales-$(date +%Y%m%d-%H%M%S).patch" 2>/dev/null
      log "aviso: hay cambios locales en archivos del repo (regla: nada de código local); los guardé en $state/ y no actualizo"
      target="$old"
    elif git reset --quiet --hard "$target"; then
      log "código: ${old:0:12} -> ${target:0:12}"
    else
      log "aviso: git reset a ${target:0:12} falló"
      target="$old"
    fi
  fi

  new="$(git rev-parse --verify -q HEAD)" || return 11
  ensure_build "$root" "$state" "$new" "$old"
}

ensure_build() {
  local root="$1" state="$2" head="$3" old="$4" built="" lock_sha marker
  [[ -f "$root/dist/.build-commit" ]] && built="$(cat "$root/dist/.build-commit")"
  [[ -f "$root/dist/index.js" && "$built" == "$head" ]] && return 0

  if [[ -f "$root/dist/index.js" && -z "$built" && -n "$old" && "$old" == "$head" ]]; then
    # dist/ de antes del lanzador (sin marca) y el código no cambió: lo adopto.
    echo "$head" >"$root/dist/.build-commit"
    return 0
  fi
  if [[ -f "$state/build-failed" && "$(cat "$state/build-failed")" == "$head" && -f "$root/dist/index.js" ]]; then
    log "aviso: el build de ${head:0:12} ya falló antes; sigo con el dist de ${built:0:12} (borrá $state/build-failed para reintentar)"
    return 0
  fi

  local npm="${ML_MCP_NPM:-npm}"
  lock_sha="$(sha256sum package-lock.json 2>/dev/null | cut -d' ' -f1)"
  marker="$root/node_modules/.launcher-lock-sha256"
  local need_ci=0
  if [[ ! -d "$root/node_modules" ]]; then
    need_ci=1
  elif [[ -f "$marker" ]]; then
    [[ "$(cat "$marker")" == "$lock_sha" ]] || need_ci=1
  elif [[ -n "$old" && "$old" != "$head" ]] && ! git diff --quiet "$old" "$head" -- package-lock.json package.json 2>/dev/null; then
    need_ci=1
  else
    echo "$lock_sha" >"$marker"
  fi

  if [[ $need_ci -eq 1 ]]; then
    local nm_tmp="$root/.tmp-nm-$$"
    rm -rf "$nm_tmp" && mkdir -p "$nm_tmp" && cp package.json package-lock.json "$nm_tmp/" || return 20
    if (cd "$nm_tmp" && timeout "${ML_MCP_NPM_TIMEOUT:-600}" "$npm" ci --no-audit --no-fund) >&2 2>&1; then
      echo "$lock_sha" >"$nm_tmp/node_modules/.launcher-lock-sha256"
      rm -rf "$root/node_modules-prev"
      [[ -d "$root/node_modules" ]] && mv "$root/node_modules" "$root/node_modules-prev"
      mv "$nm_tmp/node_modules" "$root/node_modules" || return 21
      log "npm ci ok (package-lock cambió)"
    else
      log "aviso: npm ci falló; dejo node_modules como estaba"
      rm -rf "$nm_tmp"
      echo "$head" >"$state/build-failed"
      return 22
    fi
    rm -rf "$nm_tmp"
  fi

  local out=".tmp-dist-$$"
  rm -rf "$root/$out"
  if timeout "${ML_MCP_BUILD_TIMEOUT:-300}" "$npm" run build -- --outDir "$out" >&2 2>&1 \
      && [[ -f "$root/$out/index.js" ]]; then
    echo "$head" >"$root/$out/.build-commit"
    rm -rf "$root/dist-prev"
    [[ -d "$root/dist" ]] && mv "$root/dist" "$root/dist-prev"
    mv "$root/$out" "$root/dist" || return 31
    rm -f "$state/build-failed"
    log "build ok: dist/ = ${head:0:12}"
  else
    rm -rf "${root:?}/$out"
    echo "$head" >"$state/build-failed"
    log "aviso: npm run build falló para ${head:0:12}; sigo con el dist de ${built:0:12}"
    return 30
  fi
}

main "$@"
exit $?
