import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.resolve(rootDir, 'public');
const distDir = path.resolve(rootDir, 'dist');
const port = process.env.PORT || 3000;

function loadEnvFile(filename) {
  const fullPath = path.join(rootDir, filename);
  if (!fs.existsSync(fullPath)) return;
  const raw = fs.readFileSync(fullPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile('.env.local');
loadEnvFile('.env');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg'
};

function resolveCompiledApiHandler(reqPath) {
  const cleanRel = reqPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const exactCandidate = path.resolve(distDir, `${cleanRel}.js`);
  if (exactCandidate.startsWith(distDir) && fs.existsSync(exactCandidate)) {
    return { handlerFile: exactCandidate, dynamicAction: null };
  }

  const parentRel = path.posix.dirname(cleanRel);
  const actionName = path.posix.basename(cleanRel);
  const dynamicCandidate = path.resolve(distDir, parentRel, '[action].js');
  if (dynamicCandidate.startsWith(distDir) && fs.existsSync(dynamicCandidate)) {
    return { handlerFile: dynamicCandidate, dynamicAction: actionName };
  }

  return null;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://localhost:${port}`);
  let reqPath = reqUrl.pathname;

  // Ejecutar funciones API localmente en localhost usando los handlers compilados en dist/
  if (reqPath.startsWith('/api/')) {
    const resolved = resolveCompiledApiHandler(reqPath);
    if (!resolved) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          success: false,
          error: 'API_NOT_FOUND',
          message: `No existe endpoint o falta compilar dist/ (ejecuta "npm run build") para ${reqPath}`,
        }),
      );
      return;
    }

    const queryObj = Object.fromEntries(reqUrl.searchParams.entries());
    if (resolved.dynamicAction) {
      queryObj.action = resolved.dynamicAction;
    }
    req.query = queryObj;

    if (typeof res.status !== 'function') {
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
    }
    if (typeof res.json !== 'function') {
      res.json = (payload) => {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.end(JSON.stringify(payload));
        return res;
      };
    }

    try {
      const mod = await import(pathToFileURL(resolved.handlerFile).href);
      if (typeof mod?.default !== 'function') {
        throw new Error(`El handler ${resolved.handlerFile} no exporta default(req, res).`);
      }
      await mod.default(req, res);
    } catch (apiErr) {
      console.error('[DevServer API Error]', reqPath, apiErr);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            success: false,
            error: 'LOCAL_API_ERROR',
            message: apiErr?.message || 'Error ejecutando API local',
          }),
        );
      }
    }
    return;
  }

  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

  let filePath = path.join(publicDir, reqPath);

  // Normalizar para evitar directory traversal
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const htmlCandidate = filePath + '.html';
      if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
        filePath = htmlCandidate;
      } else {
        filePath = path.join(publicDir, 'index.html');
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = mimeTypes[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500);
        res.end('Error loading resource');
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });
      res.end(content);
    });
  });
});

server.listen(port, () => {
  console.log(`\n======================================================`);
  console.log(`  ⚡ TransferYA Local Dev Server (Rama DEV + API)`);
  console.log(`  🌐 URL Local: http://localhost:${port}`);
  console.log(`======================================================\n`);
});
