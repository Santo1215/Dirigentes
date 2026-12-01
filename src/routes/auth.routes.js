import { Router } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import pool from '../db/db.js';
import auth from '../middlewares/auth.js';
import loginLimiter from '../middlewares/rateLimiter.js';

const router = Router();
const RP_NAME = 'MyDiri - Dirigentes';

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function construirRespuestaLogin(dirigente) {
  const token = jwt.sign(
    {
      id_dirigente: dirigente.id_dirigente,
      nombre: dirigente.nombre,
      segundo_nombre: dirigente.segundo_nombre,
      apellido: dirigente.apellido,
      rol: dirigente.rol,
      comite: dirigente.comite,
      id_tribu: dirigente.id_tribu,
      codigo: dirigente.codigo,
      foto: dirigente.foto,
    },
    process.env.JWT_SECRET,
    { expiresIn: '8h' }
  );

  return {
    token,
    dirigente: {
      id_dirigente: dirigente.id_dirigente,
      nombre: dirigente.nombre,
      segundo_nombre: dirigente.segundo_nombre,
      apellido: dirigente.apellido,
      rol: dirigente.rol,
      comite: dirigente.comite,
      id_tribu: dirigente.id_tribu,
      id_tribu_secundaria: dirigente.id_tribu_secundaria || null,
      tribu: dirigente.nombre_tribu,
      drive: dirigente.tribu_drive,
      codigo: dirigente.codigo,
      foto: dirigente.foto,
      usuario: dirigente.usuario,
    },
  };
}

function resolverContextoWebAuthn(req) {
  const configuredOrigins = (process.env.WEBAUTHN_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  const reqOrigin = req.headers.origin;
  let origin = reqOrigin || configuredOrigins[0];

  if (!origin) {
    throw new Error('Origen WebAuthn no especificado');
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new Error('Origen WebAuthn inválido');
  }

  if (configuredOrigins.length > 0 && !configuredOrigins.includes(origin)) {
    throw new Error('Origen no autorizado para WebAuthn');
  }

  const esLocal = parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1';
  if (parsedOrigin.protocol !== 'https:' && !esLocal) {
    throw new Error('WebAuthn requiere origen HTTPS o localhost');
  }

  const rpID = process.env.WEBAUTHN_RP_ID || parsedOrigin.hostname;
  return { origin, rpID };
}

function extraerChallengeDeClientData(response) {
  const clientDataRaw = response?.response?.clientDataJSON;
  if (!clientDataRaw) return null;
  const decoded = Buffer.from(clientDataRaw, 'base64url').toString('utf8');
  const parsed = JSON.parse(decoded);
  return parsed.challenge || null;
}

/* POST /login */
router.post('/login', loginLimiter, async (req, res) => {
  const { usuario, contrasena } = req.body;
  if (!usuario || !contrasena) {
    return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
  }

  try {
    const result = await pool.query(
      `SELECT d.*, t.nombre AS nombre_tribu, t.drive AS tribu_drive
       FROM dirigente d
       LEFT JOIN tribu t ON t.id_tribu = d.id_tribu
       WHERE d.usuario = $1`,
      [usuario.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }

    const dirigente = result.rows[0];

    const valido = await bcrypt.compare(contrasena.trim(), dirigente.contrasena);
    if (!valido) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }

    res.json(construirRespuestaLogin(dirigente));
  } catch (err) {
    console.error('Error en login:', err);
    res.status(500).json({ error: 'Error en login' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   BIOMETRÍA MÓVIL (TOKEN REVOCABLE EN SECURESTORE, SIN CONTRASEÑAS)
═══════════════════════════════════════════════════════════════ */

/* POST /auth/biometric/register — Emite un token biométrico revocable asociado al usuario autenticado */
router.post('/auth/biometric/register', auth, async (req, res) => {
  const { deviceName } = req.body || {};
  const idDirigente = req.user.id_dirigente;

  try {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);

    await pool.query(
      `INSERT INTO biometric_tokens (id_dirigente, token_hash, device_name, expires_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days')`,
      [idDirigente, tokenHash, deviceName ? String(deviceName).slice(0, 100) : 'mobile']
    );

    res.status(201).json({
      biometricToken: rawToken,
      mensaje: 'Acceso biométrico registrado de forma segura',
    });
  } catch (err) {
    console.error('Error registrando token biométrico:', err);
    res.status(500).json({ error: 'No se pudo activar el acceso biométrico' });
  }
});

/* POST /auth/biometric/login — Valida y rota el token biométrico sin usar contraseña */
router.post('/auth/biometric/login', loginLimiter, async (req, res) => {
  const { biometricToken } = req.body || {};
  if (!biometricToken || typeof biometricToken !== 'string') {
    return res.status(400).json({ error: 'Token biométrico requerido' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const currentHash = hashToken(biometricToken.trim());

    const result = await client.query(
      `SELECT bt.id AS token_id, d.*, t.nombre AS nombre_tribu, t.drive AS tribu_drive
       FROM biometric_tokens bt
       JOIN dirigente d ON d.id_dirigente = bt.id_dirigente
       LEFT JOIN tribu t ON t.id_tribu = d.id_tribu
       WHERE bt.token_hash = $1
         AND bt.expires_at > NOW()
       FOR UPDATE OF bt`,
      [currentHash]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({
        error: 'La sesión biométrica expiró o fue revocada. Ingresa con tu contraseña.',
      });
    }

    const row = result.rows[0];
    const nextRawToken = crypto.randomBytes(32).toString('hex');
    const nextHash = hashToken(nextRawToken);

    await client.query(
      `UPDATE biometric_tokens
       SET token_hash = $1,
           last_used_at = NOW(),
           expires_at = NOW() + INTERVAL '30 days'
       WHERE id = $2`,
      [nextHash, row.token_id]
    );

    await client.query('COMMIT');

    res.json({
      ...construirRespuestaLogin(row),
      biometricToken: nextRawToken,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error en login biométrico:', err);
    res.status(500).json({ error: 'Error al validar acceso biométrico' });
  } finally {
    client.release();
  }
});

/* POST /auth/biometric/revoke — Revoca tokens biométricos del usuario */
router.post('/auth/biometric/revoke', auth, async (req, res) => {
  const { biometricToken } = req.body || {};
  const idDirigente = req.user.id_dirigente;

  try {
    if (biometricToken) {
      await pool.query(
        `DELETE FROM biometric_tokens WHERE id_dirigente = $1 AND token_hash = $2`,
        [idDirigente, hashToken(biometricToken)]
      );
    } else {
      await pool.query(
        `DELETE FROM biometric_tokens WHERE id_dirigente = $1`,
        [idDirigente]
      );
    }
    res.json({ mensaje: 'Acceso biométrico desactivado' });
  } catch (err) {
    console.error('Error revocando token biométrico:', err);
    res.status(500).json({ error: 'Error al desactivar acceso biométrico' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   WEBAUTHN / PASSKEYS (BIOMETRÍA WEB EN SAFARI / CHROME / PWA)
═══════════════════════════════════════════════════════════════ */

/* GET /auth/webauthn/status — Indica si el usuario tiene passkeys registradas */
router.get('/auth/webauthn/status', auth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT COUNT(*)::int AS total FROM webauthn_credentials WHERE id_dirigente = $1`,
      [req.user.id_dirigente]
    );
    const total = result.rows[0]?.total || 0;
    res.json({ enabled: total > 0, count: total });
  } catch (err) {
    console.error('Error consultando estado WebAuthn:', err);
    res.status(500).json({ error: 'Error al consultar passkeys' });
  }
});

/* DELETE /auth/webauthn/credentials — Elimina passkeys registradas del usuario */
router.delete('/auth/webauthn/credentials', auth, async (req, res) => {
  try {
    await pool.query(
      `DELETE FROM webauthn_credentials WHERE id_dirigente = $1`,
      [req.user.id_dirigente]
    );
    res.json({ mensaje: 'Passkeys eliminadas correctamente' });
  } catch (err) {
    console.error('Error eliminando passkeys:', err);
    res.status(500).json({ error: 'Error al eliminar passkeys' });
  }
});

/* POST /auth/webauthn/register/options */
router.post('/auth/webauthn/register/options', auth, async (req, res) => {
  let ctx;
  try {
    ctx = resolverContextoWebAuthn(req);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const idDirigente = req.user.id_dirigente;
    const [dirRes, credsRes] = await Promise.all([
      pool.query(
        `SELECT id_dirigente, nombre, apellido, usuario FROM dirigente WHERE id_dirigente = $1`,
        [idDirigente]
      ),
      pool.query(
        `SELECT credential_id, transports FROM webauthn_credentials WHERE id_dirigente = $1`,
        [idDirigente]
      ),
    ]);

    if (dirRes.rows.length === 0) {
      return res.status(404).json({ error: 'Dirigente no encontrado' });
    }

    const dirigente = dirRes.rows[0];
    const excludeCredentials = credsRes.rows.map((c) => ({
      id: c.credential_id,
      transports: c.transports ? JSON.parse(c.transports) : undefined,
    }));

    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: ctx.rpID,
      userID: new TextEncoder().encode(String(dirigente.id_dirigente)),
      userName: dirigente.usuario || String(dirigente.id_dirigente),
      userDisplayName: `${dirigente.nombre} ${dirigente.apellido}`.trim(),
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });

    await pool.query(`DELETE FROM webauthn_challenges WHERE expires_at < NOW()`);
    await pool.query(
      `INSERT INTO webauthn_challenges (challenge, id_dirigente, type, expires_at)
       VALUES ($1, $2, 'registration', NOW() + INTERVAL '5 minutes')`,
      [options.challenge, idDirigente]
    );

    res.json(options);
  } catch (err) {
    console.error('Error generando opciones de registro WebAuthn:', err);
    res.status(500).json({ error: 'Error al iniciar registro biométrico web' });
  }
});

/* POST /auth/webauthn/register/verify */
router.post('/auth/webauthn/register/verify', auth, async (req, res) => {
  let ctx;
  try {
    ctx = resolverContextoWebAuthn(req);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const { response } = req.body || {};
  if (!response) {
    return res.status(400).json({ error: 'Respuesta de credencial requerida' });
  }

  try {
    const idDirigente = req.user.id_dirigente;
    const challengeRecibido = extraerChallengeDeClientData(response);
    if (!challengeRecibido) {
      return res.status(400).json({ error: 'Challenge inválido en la respuesta' });
    }

    const chRes = await pool.query(
      `DELETE FROM webauthn_challenges
       WHERE challenge = $1 AND id_dirigente = $2 AND type = 'registration' AND expires_at > NOW()
       RETURNING challenge`,
      [challengeRecibido, idDirigente]
    );

    if (chRes.rows.length === 0) {
      return res.status(400).json({ error: 'El desafío de registro expiró o es inválido' });
    }

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: chRes.rows[0].challenge,
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      requireUserVerification: true,
    });

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'No se pudo verificar la credencial biométrica' });
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const publicKeyBase64Url = Buffer.from(credential.publicKey).toString('base64url');

    await pool.query(
      `INSERT INTO webauthn_credentials
       (id_dirigente, credential_id, public_key, counter, device_type, backed_up, transports)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (credential_id) DO UPDATE
       SET public_key = EXCLUDED.public_key,
           counter = EXCLUDED.counter`,
      [
        idDirigente,
        credential.id,
        publicKeyBase64Url,
        credential.counter || 0,
        credentialDeviceType || null,
        Boolean(credentialBackedUp),
        JSON.stringify(credential.transports || []),
      ]
    );

    res.status(201).json({
      verified: true,
      mensaje: 'Passkey / biometría web activada correctamente',
    });
  } catch (err) {
    console.error('Error verificando registro WebAuthn:', err);
    res.status(400).json({ error: 'Error verificando la credencial biométrica' });
  }
});

/* POST /auth/webauthn/login/options */
router.post('/auth/webauthn/login/options', loginLimiter, async (req, res) => {
  let ctx;
  try {
    ctx = resolverContextoWebAuthn(req);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const { usuario } = req.body || {};
    let allowCredentials = [];
    let idDirigente = null;

    if (usuario && usuario.trim()) {
      const userRes = await pool.query(
        `SELECT id_dirigente FROM dirigente WHERE usuario = $1`,
        [usuario.trim()]
      );
      if (userRes.rows.length > 0) {
        idDirigente = userRes.rows[0].id_dirigente;
        const credsRes = await pool.query(
          `SELECT credential_id, transports FROM webauthn_credentials WHERE id_dirigente = $1`,
          [idDirigente]
        );
        allowCredentials = credsRes.rows.map((c) => ({
          id: c.credential_id,
          transports: c.transports ? JSON.parse(c.transports) : undefined,
        }));
      }
    }

    const options = await generateAuthenticationOptions({
      rpID: ctx.rpID,
      allowCredentials: allowCredentials.length > 0 ? allowCredentials : undefined,
      userVerification: 'required',
    });

    await pool.query(`DELETE FROM webauthn_challenges WHERE expires_at < NOW()`);
    await pool.query(
      `INSERT INTO webauthn_challenges (challenge, id_dirigente, type, expires_at)
       VALUES ($1, $2, 'authentication', NOW() + INTERVAL '5 minutes')`,
      [options.challenge, idDirigente]
    );

    res.json(options);
  } catch (err) {
    console.error('Error generando opciones login WebAuthn:', err);
    res.status(500).json({ error: 'Error al iniciar autenticación biométrica web' });
  }
});

/* POST /auth/webauthn/login/verify */
router.post('/auth/webauthn/login/verify', loginLimiter, async (req, res) => {
  let ctx;
  try {
    ctx = resolverContextoWebAuthn(req);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const { response } = req.body || {};
  if (!response || !response.id) {
    return res.status(400).json({ error: 'Respuesta de autenticación requerida' });
  }

  try {
    const challengeRecibido = extraerChallengeDeClientData(response);
    if (!challengeRecibido) {
      return res.status(400).json({ error: 'Challenge inválido en la respuesta' });
    }

    const chRes = await pool.query(
      `DELETE FROM webauthn_challenges
       WHERE challenge = $1 AND type = 'authentication' AND expires_at > NOW()
       RETURNING challenge, id_dirigente`,
      [challengeRecibido]
    );

    if (chRes.rows.length === 0) {
      return res.status(401).json({ error: 'El desafío expiró o es inválido. Intenta nuevamente.' });
    }

    const credRes = await pool.query(
      `SELECT wc.*, d.*, t.nombre AS nombre_tribu, t.drive AS tribu_drive
       FROM webauthn_credentials wc
       JOIN dirigente d ON d.id_dirigente = wc.id_dirigente
       LEFT JOIN tribu t ON t.id_tribu = d.id_tribu
       WHERE wc.credential_id = $1`,
      [response.id]
    );

    if (credRes.rows.length === 0) {
      return res.status(401).json({ error: 'Passkey no reconocida en este servidor' });
    }

    const row = credRes.rows[0];
    if (chRes.rows[0].id_dirigente && Number(chRes.rows[0].id_dirigente) !== Number(row.id_dirigente)) {
      return res.status(401).json({ error: 'La credencial no corresponde al usuario solicitado' });
    }

    const credential = {
      id: row.credential_id,
      publicKey: new Uint8Array(Buffer.from(row.public_key, 'base64url')),
      counter: Number(row.counter) || 0,
      transports: row.transports ? JSON.parse(row.transports) : undefined,
    };

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: chRes.rows[0].challenge,
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      credential,
      requireUserVerification: true,
    });

    if (!verification.verified) {
      return res.status(401).json({ error: 'Autenticación biométrica inválida' });
    }

    await pool.query(
      `UPDATE webauthn_credentials SET counter = $1 WHERE credential_id = $2`,
      [verification.authenticationInfo.newCounter, row.credential_id]
    );

    res.json(construirRespuestaLogin(row));
  } catch (err) {
    console.error('Error verificando login WebAuthn:', err);
    res.status(401).json({ error: 'No se pudo verificar la autenticación biométrica' });
  }
});

export default router;
