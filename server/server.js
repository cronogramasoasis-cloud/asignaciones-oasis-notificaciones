require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cron = require('node-cron');
const { DateTime } = require('luxon');
const { initializeApp, cert, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'America/Caracas';
const PUBLIC_APP_URL = process.env.PUBLIC_APP_URL || 'https://cronogramas-oasis.netlify.app/';
const PORT = Number(process.env.PORT || 3000);
const CRON_SCHEDULE = process.env.CRON_SCHEDULE || '*/5 * * * *';
const RUN_ONCE = process.env.RUN_ONCE === 'true' || process.argv.includes('--once');

const DAY_BEFORE_NOON_HOUR = Number(process.env.AVISO_DIA_ANTERIOR_MEDIODIA_HORA ?? 12);
const DAY_BEFORE_NOON_MINUTE = Number(process.env.AVISO_DIA_ANTERIOR_MEDIODIA_MINUTO ?? 0);
const DAY_BEFORE_HOUR = Number(process.env.AVISO_DIA_ANTERIOR_HORA ?? process.env.ENSAYO_AVISO_DIA_ANTERIOR_HORA ?? 18);
const DAY_BEFORE_MINUTE = Number(process.env.AVISO_DIA_ANTERIOR_MINUTO ?? process.env.ENSAYO_AVISO_DIA_ANTERIOR_MINUTO ?? 0);
const SAME_DAY_HOUR = Number(process.env.AVISO_MISMO_DIA_HORA ?? process.env.ENSAYO_AVISO_MISMO_DIA_HORA ?? 8);
const SAME_DAY_MINUTE = Number(process.env.AVISO_MISMO_DIA_MINUTO ?? process.env.ENSAYO_AVISO_MISMO_DIA_MINUTO ?? 0);
const EVENT_PROCESSING_LEASE_MS = 8 * 60 * 1000;

function fail(message) {
  console.error(`[NOTIFICACIONES] ${message}`);
  process.exit(1);
}

function initAdmin() {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      initializeApp({ credential: cert(serviceAccount) });
      console.log('[NOTIFICACIONES] Firebase Admin inicializado con FIREBASE_SERVICE_ACCOUNT_JSON.');
      return;
    }

    const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (credentialsPath) {
      const absolutePath = path.resolve(process.cwd(), credentialsPath);
      if (!fs.existsSync(absolutePath)) {
        fail(`No existe GOOGLE_APPLICATION_CREDENTIALS: ${absolutePath}`);
      }
      const serviceAccount = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
      initializeApp({ credential: cert(serviceAccount) });
      console.log(`[NOTIFICACIONES] Firebase Admin inicializado con ${absolutePath}.`);
      return;
    }

    initializeApp({ credential: applicationDefault() });
    console.log('[NOTIFICACIONES] Firebase Admin inicializado con Application Default Credentials.');
  } catch (error) {
    fail(`No se pudo inicializar Firebase Admin: ${error.message}`);
  }
}

initAdmin();

const db = getFirestore();
const messaging = getMessaging();

const app = express();
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'asignaciones-oasis-notificaciones',
    timezone: APP_TIMEZONE,
    cron: CRON_SCHEDULE,
    now: DateTime.now().setZone(APP_TIMEZONE).toISO()
  });
});
app.get('/', (_req, res) => res.status(200).send('A.S.A.F. — servidor de notificaciones activo.'));

let server = null;
if (!RUN_ONCE) {
  server = app.listen(PORT, () => {
    console.log(`[NOTIFICACIONES] Servidor escuchando en puerto ${PORT}.`);
    console.log(`[NOTIFICACIONES] Zona horaria: ${APP_TIMEZONE}.`);
    console.log(`[NOTIFICACIONES] Cron: ${CRON_SCHEDULE}.`);
  });
}

let cronEnCurso = false;

function numeroMesClave(month) {
  return `${month.month}-${month.year}`;
}

function mesSiguienteClave(now) {
  return numeroMesClave(now.plus({ months: 1 }));
}

function parseMesAnio(clave) {
  const [mes, anio] = String(clave || '').split('-').map(Number);
  if (!Number.isInteger(mes) || !Number.isInteger(anio) || mes < 1 || mes > 12) return null;
  return { mes, anio };
}

function toMillis(value) {
  if (!value) return null;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof value === 'object' && Number.isFinite(value.seconds)) {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  return null;
}

function parseHora(hora) {
  const text = String(hora || '').trim();
  const match = text.match(/^(\d{1,2}):(\d{2})(?:\s*([ap])\.?\s*m\.?)?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiano = String(match[3] || '').toLowerCase();
  if (minute < 0 || minute > 59) return null;
  if (meridiano) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (meridiano === 'p' ? 12 : 0);
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

function fechaEnsayo(item) {
  const hora = parseHora(item.hora_ensayo);
  if (!hora) return null;

  // Los documentos nuevos guardan la fecha real del ensayo. Se mantiene
  // compatibilidad con ensayos antiguos que solo guardaban dia_ensayo y mes_anio.
  const fechaISO = String(item.fecha_ensayo || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(fechaISO)) {
    const dt = DateTime.fromISO(fechaISO, { zone: APP_TIMEZONE }).set({
      hour: hora.hour, minute: hora.minute, second: 0, millisecond: 0
    });
    if (dt.isValid && dt.toISODate() === fechaISO) return dt;
  }

  const info = parseMesAnio(item.mes_anio_ensayo || item.mes_anio);
  const dia = Number(item.dia_ensayo);
  if (!info || !Number.isInteger(dia)) return null;
  const dt = DateTime.fromObject({
    year: info.anio,
    month: info.mes,
    day: dia,
    hour: hora.hour,
    minute: hora.minute,
    second: 0,
    millisecond: 0
  }, { zone: APP_TIMEZONE });
  return dt.isValid ? dt : null;
}

function formatoFecha(dt) {
  return dt.setLocale('es').toFormat("cccc d 'de' LLLL");
}

function hashEventKey(eventKey) {
  return crypto.createHash('sha256').update(eventKey).digest('hex');
}

function eventoCompletado(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.estado === 'pendiente' || data.estado === 'procesando') return false;
  if (data.estado === 'enviado' || data.estado === 'solo_centro' || data.estado === 'sin_pendientes') return true;
  if (data.solo_centro === true) return true;
  return toMillis(data.enviado_en) !== null && Number(data.envios_exitosos || 0) > 0;
}

async function eventoYaCompletado(eventKey) {
  const ref = db.collection('notificaciones_enviadas').doc(hashEventKey(eventKey));
  const snap = await ref.get();
  return snap.exists && eventoCompletado(snap.data() || {});
}

async function reclamarEvento(eventKey, payload) {
  const ref = db.collection('notificaciones_enviadas').doc(hashEventKey(eventKey));
  const ahoraMs = Date.now();
  const reclamada = await db.runTransaction(async transaction => {
    const snap = await transaction.get(ref);
    const anterior = snap.exists ? (snap.data() || {}) : {};
    if (snap.exists) {
      if (eventoCompletado(anterior)) return false;
      const venceMs = toMillis(anterior.procesando_hasta);
      if (anterior.estado === 'procesando' && venceMs !== null && venceMs > ahoraMs) return false;
      // Compatibilidad con reservas antiguas que no tenían estado ni vencimiento.
      // Si son recientes, podrían pertenecer a otro proceso todavía activo.
      const creadoMs = toMillis(anterior.fecha_creacion);
      if (!anterior.estado && creadoMs !== null && ahoraMs - creadoMs < EVENT_PROCESSING_LEASE_MS) return false;
    }

    const cambios = {
      event_key: eventKey,
      tipo: payload.type || 'oasis',
      estado: 'procesando',
      procesando_hasta: new Date(ahoraMs + EVENT_PROCESSING_LEASE_MS),
      ultima_actualizacion: FieldValue.serverTimestamp()
    };
    if (!snap.exists || !anterior.fecha_creacion) cambios.fecha_creacion = FieldValue.serverTimestamp();
    transaction.set(ref, cambios, { merge: true });
    return true;
  });
  return reclamada ? ref : null;
}

async function liberarEvento(ref) {
  if (!ref) return;
  try {
    await ref.delete();
  } catch (error) {
    console.warn('[NOTIFICACIONES] No se pudo liberar evento reservado:', error.message);
  }
}

function esTokenInvalido(error) {
  const code = String(error?.code || '').toLowerCase();
  return code.includes('registration-token-not-registered')
    || code.includes('invalid-registration-token')
    || code.includes('unregistered');
}

async function quitarTokensInvalidos(invalidByUser) {
  for (const [uid, tokens] of invalidByUser.entries()) {
    if (!tokens.length) continue;
    try {
      await db.collection('usuarios').doc(uid).update({
        fcm_tokens: FieldValue.arrayRemove(...tokens)
      });
    } catch (error) {
      console.warn(`[NOTIFICACIONES] No se pudieron limpiar tokens de ${uid}: ${error.message}`);
    }
  }
}

function obtenerIdsEquipoNotificables(equipo) {
  const suplenciasPorUid = new Map();
  for (const miembro of (Array.isArray(equipo) ? equipo : [])) {
    const uid = String(miembro?.id_usuario || '').trim();
    if (!uid) continue;
    // Una sola entrada con suplencia pendiente basta para excluir al UID entero,
    // aunque datos antiguos hayan duplicado a la persona en el mismo equipo.
    suplenciasPorUid.set(uid, suplenciasPorUid.get(uid) === true || miembro?.suplencia_solicitada === true);
  }
  // El equipo actual es la fuente de verdad: una persona retirada del array
  // deja de ser destinataria; una suplencia pendiente también la excluye.
  return [...suplenciasPorUid.entries()]
    .filter(([, suplenciaPendiente]) => !suplenciaPendiente)
    .map(([uid]) => uid);
}

async function obtenerDestinatarios(userIds, excluirUid = '') {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean).filter(uid => uid !== excluirUid))];
  if (!uniqueIds.length) return [];

  const refs = uniqueIds.map(uid => db.collection('usuarios').doc(uid));
  const docs = await db.getAll(...refs);
  const destinatarios = [];

  docs.forEach(snapshot => {
    if (!snapshot.exists) return;
    const data = snapshot.data() || {};
    const tokens = data.fcm_push_enabled === false
      ? []
      : (Array.isArray(data.fcm_tokens) ? data.fcm_tokens.filter(Boolean) : []);
    destinatarios.push({
      uid: snapshot.id,
      nombre: data.nombre_completo || 'Integrante',
      tokens: [...new Set(tokens)]
    });
  });

  return destinatarios;
}

async function obtenerTodosDestinatarios(filtro) {
  const snap = await db.collection('usuarios').get();
  const destinatarios = [];
  snap.forEach(snapshot => {
    const data = snapshot.data() || {};
    if (filtro && !filtro(data)) return;
    const tokens = data.fcm_push_enabled === false
      ? []
      : (Array.isArray(data.fcm_tokens) ? data.fcm_tokens.filter(Boolean) : []);
    destinatarios.push({
      uid: snapshot.id,
      nombre: data.nombre_completo || 'Integrante',
      tokens: [...new Set(tokens)]
    });
  });
  return destinatarios;
}

async function obtenerDestinatariosPendientesDisponibilidad(mesClave) {
  const [usuariosSnap, disponibilidadesSnap] = await Promise.all([
    db.collection('usuarios').get(),
    db.collection('disponibilidades').where('mes_anio', '==', mesClave).get()
  ]);

  // La app considera completada una disponibilidad únicamente en estado enviado.
  // Los documentos reiniciados permanecen como pendiente y deben recibir aviso.
  const enviados = new Set();
  disponibilidadesSnap.forEach(docSnap => {
    const data = docSnap.data() || {};
    if (data.estado !== 'enviado') return;
    const uid = String(data.id_usuario || '').trim();
    if (uid) enviados.add(uid);
  });

  const destinatarios = [];
  usuariosSnap.forEach(userSnap => {
    if (enviados.has(userSnap.id)) return;
    const data = userSnap.data() || {};
    const tokens = data.fcm_push_enabled === false
      ? []
      : (Array.isArray(data.fcm_tokens) ? [...new Set(data.fcm_tokens.filter(Boolean))] : []);
    destinatarios.push({
      uid: userSnap.id,
      nombre: data.nombre_completo || 'Integrante',
      tokens
    });
  });
  return destinatarios;
}

async function marcarEventoSinPendientes(eventKey, tipo) {
  const ref = db.collection('notificaciones_enviadas').doc(hashEventKey(eventKey));
  await ref.set({
    event_key: eventKey,
    tipo: tipo || 'disponibilidad',
    estado: 'sin_pendientes',
    destinatarios: 0,
    procesado_en: FieldValue.serverTimestamp(),
    ultima_actualizacion: FieldValue.serverTimestamp()
  }, { merge: true });
}

async function registrarNotificacionEnCentro(uid, eventKey, notification) {
  if (!uid || !eventKey) return false;
  const ref = db.collection('usuarios').doc(uid);
  const id = hashEventKey(`${eventKey}|centro|${uid}`);
  const item = {
    id,
    titulo: String(notification.title || 'A.S.A.F.'),
    cuerpo: String(notification.body || 'Tienes una nueva actualización.'),
    tipo: String(notification.type || 'asaf'),
    fecha_creacion: DateTime.now().setZone(APP_TIMEZONE).toMillis(),
    datos: Object.fromEntries(Object.entries(notification.extra || {}).map(([k, v]) => [k, String(v)]))
  };

  return db.runTransaction(async transaction => {
    const snap = await transaction.get(ref);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    const historial = Array.isArray(data.notificaciones_app) ? data.notificaciones_app : [];
    // Una entrada ya existente también cuenta como guardada: es el caso normal
    // cuando un envío push falló y el backend está reintentando el mismo evento.
    if (historial.some(aviso => aviso && aviso.id === id)) return true;
    // Limitar el perfil a los 100 avisos más recientes para evitar que el
    // documento de usuario crezca sin límite y conservar la biblioteca/perfil existente.
    transaction.update(ref, { notificaciones_app: [...historial, item].slice(-100) });
    return true;
  });
}

async function enviarNotificacion(destinatarios, { title, body, type, extra = {} }, eventKey = '') {
  if (!destinatarios.length) return { successCount: 0, failureCount: 0, destinatarios: 0, tokensDisponibles: 0, erroresCentro: 0 };

  // El historial se escribe en la misma cuenta de cada destinatario del push,
  // incluso si la notificación llega a varios de sus dispositivos.
  const guardados = await Promise.allSettled(destinatarios.map(user =>
    registrarNotificacionEnCentro(user.uid, eventKey, { title, body, type, extra })
  ));
  let erroresCentro = 0;
  const centroGuardadoUids = new Set();
  guardados.forEach((resultado, index) => {
    const uid = destinatarios[index]?.uid;
    if (resultado.status === 'fulfilled' && resultado.value === true) {
      if (uid) centroGuardadoUids.add(uid);
      return;
    }
    if (resultado.status === 'rejected') {
      erroresCentro += 1;
      const detalle = resultado.reason?.message || resultado.reason;
      console.warn(`[NOTIFICACIONES] No se guardó el aviso en el centro de ${uid}: ${detalle}`);
    } else {
      // El perfil desapareció entre la lectura de destinatarios y la escritura.
      // Ya no hay una cuenta válida a la que debamos enviar el aviso.
      console.warn(`[NOTIFICACIONES] Se omitió el aviso para ${uid}: el perfil ya no existe.`);
    }
  });

  // No enviar push si no se pudo guardar primero el aviso en el centro. Así un
  // fallo temporal de Firestore no deja una entrega parcial sin posibilidad de reintento.
  const destinatariosConCentro = destinatarios.filter(user => centroGuardadoUids.has(user.uid));
  const eventoRef = db.collection('notificaciones_enviadas').doc(hashEventKey(eventKey));
  const eventoSnap = eventKey ? await eventoRef.get() : null;
  const tokensEntregados = new Set(
    Array.isArray(eventoSnap?.data()?.tokens_entregados)
      ? eventoSnap.data().tokens_entregados.filter(Boolean)
      : []
  );

  const mensajes = [];
  for (const user of destinatariosConCentro) {
    for (const token of user.tokens) {
      // Un evento puede tener varios dispositivos. Guardar la huella de cada
      // token exitoso permite reintentar solo los que fallaron temporalmente.
      const tokenHash = hashEventKey(`${eventKey}|${user.uid}|${token}`);
      if (tokensEntregados.has(tokenHash)) continue;
      mensajes.push({
        token,
        tokenHash,
        uid: user.uid,
        message: {
          token,
          data: {
            title: String(title),
            body: String(body),
            type: String(type),
            url: PUBLIC_APP_URL,
            ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)]))
          },
          // Los avisos son contenido visible y sensible al horario. La prioridad
          // alta reduce retrasos del navegador cuando la app está en segundo plano.
          webpush: { headers: { Urgency: 'high' } },
          android: { priority: 'high' }
        }
      });
    }
  }

  // Si todos los dispositivos ya recibieron el aviso en una ejecución previa,
  // el evento está completo aunque esta pasada no tenga mensajes nuevos.
  if (!mensajes.length) {
    return {
      successCount: tokensEntregados.size,
      failureCount: 0,
      destinatarios: destinatarios.length,
      tokensDisponibles: 0,
      erroresCentro
    };
  }

  let successCount = tokensEntregados.size;
  let failureCount = 0;
  const invalidByUser = new Map();

  for (let i = 0; i < mensajes.length; i += 500) {
    const chunk = mensajes.slice(i, i + 500);
    const response = await messaging.sendEach(chunk.map(item => item.message));
    const hashesEntregadosEnChunk = [];

    response.responses.forEach((result, localIndex) => {
      const target = chunk[localIndex];
      if (result.success) {
        successCount += 1;
        if (target?.tokenHash) hashesEntregadosEnChunk.push(target.tokenHash);
        return;
      }
      failureCount += 1;
      if (target && esTokenInvalido(result.error)) {
        if (!invalidByUser.has(target.uid)) invalidByUser.set(target.uid, []);
        invalidByUser.get(target.uid).push(target.token);
      }
      console.warn('[NOTIFICACIONES] FCM rechazó un token:', result.error?.code || result.error?.message || result.error);
    });

    // Registrar las entregas por dispositivo antes de pasar al siguiente lote.
    // Así, si un lote posterior falla, no se vuelven a enviar los avisos ya entregados.
    if (hashesEntregadosEnChunk.length) {
      await eventoRef.set({
        tokens_entregados: FieldValue.arrayUnion(...hashesEntregadosEnChunk),
        ultima_entrega_push_en: FieldValue.serverTimestamp()
      }, { merge: true });
      hashesEntregadosEnChunk.forEach(hash => tokensEntregados.add(hash));
    }
  }

  await quitarTokensInvalidos(invalidByUser);
  return { successCount, failureCount, destinatarios: destinatarios.length, tokensDisponibles: mensajes.length, erroresCentro };
}

async function obtenerEstadoBackend() {
  const ref = db.collection('configuracion').doc('notificaciones_backend');
  const snap = await ref.get();
  if (!snap.exists) {
    const ahora = FieldValue.serverTimestamp();
    await ref.set({
      inicializado: true,
      inicializado_en: ahora,
      ultima_revision_en: ahora
    }, { merge: true });
    return { inicializado: false, ref };
  }
  return { inicializado: true, ref };
}

async function actualizarUltimaRevision(ref) {
  await ref.set({ ultima_revision_en: FieldValue.serverTimestamp() }, { merge: true });
}

async function enviarEventoUnico(eventKey, notification, destinatarios) {
  const porUid = new Map();
  for (const destinatario of (Array.isArray(destinatarios) ? destinatarios : [])) {
    if (destinatario?.uid && !porUid.has(destinatario.uid)) porUid.set(destinatario.uid, destinatario);
  }
  const unicos = [...porUid.values()];
  if (!unicos.length) {
    console.warn(`[NOTIFICACIONES] Evento ${notification.type || eventKey} sin usuarios destinatarios.`);
    return false;
  }

  // Las notificaciones generales se registran por destinatario. Si un usuario
  // falla, el siguiente ciclo reintenta solo ese envío sin duplicar al resto.
  if (unicos.length > 1) {
    const claim = await reclamarEvento(eventKey, notification);
    if (!claim) return false;
    const clavesIndividuales = unicos.map(user => `${eventKey}|destinatario|${user.uid}`);
    try {
      const resultados = await Promise.allSettled(unicos.map(async (user, index) => {
        const clave = clavesIndividuales[index];
        if (await eventoYaCompletado(clave)) return true;
        const completado = await enviarEventoUnico(clave, notification, [user]);
        return completado || await eventoYaCompletado(clave);
      }));

      const pendientes = [];
      for (let i = 0; i < resultados.length; i++) {
        const resultado = resultados[i];
        let completado = resultado.status === 'fulfilled' && resultado.value === true;
        if (!completado) {
          try { completado = await eventoYaCompletado(clavesIndividuales[i]); }
          catch (error) { console.warn(`[NOTIFICACIONES] No se pudo verificar el envío a ${unicos[i].uid}: ${error.message}`); }
        }
        if (!completado) pendientes.push(unicos[i].uid);
        if (resultado.status === 'rejected') {
          console.warn(`[NOTIFICACIONES] Falló el envío a ${unicos[i].uid}: ${resultado.reason?.message || resultado.reason}`);
        }
      }

      if (pendientes.length) {
        await claim.set({
          estado: 'pendiente',
          destinatarios: unicos.length,
          destinatarios_pendientes: pendientes,
          ultima_revision_en: FieldValue.serverTimestamp(),
          procesando_hasta: FieldValue.delete(),
          ultimo_error: `No se completó la entrega a ${pendientes.length} destinatario(s).`
        }, { merge: true });
        console.warn(`[NOTIFICACIONES] Evento ${notification.type || eventKey} incompleto; se reintentará para ${pendientes.length} destinatario(s).`);
        return false;
      }

      await claim.set({
        estado: 'enviado',
        destinatarios: unicos.length,
        destinatarios_pendientes: [],
        envios_exitosos: unicos.length,
        envios_fallidos: 0,
        historial_guardado: true,
        enviado_en: FieldValue.serverTimestamp(),
        procesando_hasta: FieldValue.delete(),
        ultimo_error: FieldValue.delete()
      }, { merge: true });
      return true;
    } catch (error) {
      await claim.set({
        estado: 'pendiente',
        ultima_revision_en: FieldValue.serverTimestamp(),
        procesando_hasta: FieldValue.delete(),
        ultimo_error: String(error?.message || error).slice(0, 500)
      }, { merge: true }).catch(() => {});
      throw error;
    }
  }

  const claim = await reclamarEvento(eventKey, notification);
  if (!claim) return false;
  try {
    const resultado = await enviarNotificacion(unicos, notification, eventKey);

    // Si FCM aceptó algunos dispositivos y rechazó otros, conservar los éxitos
    // y reintentar en el siguiente ciclo únicamente los tokens pendientes.
    if (resultado.failureCount > 0) {
      await claim.set({
        estado: 'pendiente',
        envios_exitosos: resultado.successCount,
        envios_fallidos: resultado.failureCount,
        destinatarios: resultado.destinatarios,
        historial_guardado: true,
        ultima_revision_en: FieldValue.serverTimestamp(),
        procesando_hasta: FieldValue.delete(),
        ultimo_error: `FCM rechazó ${resultado.failureCount} dispositivo(s); se reintentará.`
      }, { merge: true });
      console.warn(`[NOTIFICACIONES] Evento ${notification.type || eventKey} parcialmente entregado; quedan ${resultado.failureCount} dispositivo(s) por reintentar.`);
      return false;
    }

    // Sin tokens push sigue siendo una entrega válida al centro de notificaciones.
    if (!resultado.successCount) {
      if (!resultado.tokensDisponibles && resultado.erroresCentro === 0) {
        await claim.set({
          estado: 'solo_centro',
          envios_exitosos: 0,
          envios_fallidos: 0,
          destinatarios: resultado.destinatarios,
          historial_guardado: true,
          solo_centro: true,
          enviado_en: FieldValue.serverTimestamp(),
          procesando_hasta: FieldValue.delete()
        }, { merge: true });
        return true;
      }
      await liberarEvento(claim);
      console.warn(`[NOTIFICACIONES] Evento ${notification.type || eventKey} sin entrega completada; se reintentará.`);
      return false;
    }
    await claim.set({
      estado: 'enviado',
      envios_exitosos: resultado.successCount,
      envios_fallidos: 0,
      destinatarios: resultado.destinatarios,
      historial_guardado: true,
      enviado_en: FieldValue.serverTimestamp(),
      procesando_hasta: FieldValue.delete(),
      ultimo_error: FieldValue.delete()
    }, { merge: true });
    return true;
  } catch (error) {
    // No borrar el documento al fallar la operación: puede contener huellas
    // de dispositivos que ya recibieron el aviso en un lote anterior.
    await claim.set({
      estado: 'pendiente',
      ultima_revision_en: FieldValue.serverTimestamp(),
      procesando_hasta: FieldValue.delete(),
      ultimo_error: String(error?.message || error).slice(0, 500)
    }, { merge: true }).catch(() => {});
    throw error;
  }
}

async function procesarSuplencias(now, initializedAtMs) {
  const snap = await db.collection('horarios_servicios')
    .where('suplencia_notificacion_pendiente', '==', true)
    .get();
  if (snap.empty) return 0;

  let operadores = null;
  let procesadas = 0;
  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    const equipo = Array.isArray(data.equipo) ? data.equipo : [];
    const info = parseMesAnio(data.mes_anio);
    const dia = Number(data.dia);
    const version = data.suplencia_notificacion_actualizada_en;
    if (!info || !Number.isInteger(dia)) continue;

    const fechaServicio = DateTime.fromObject({ year: info.anio, month: info.mes, day: dia }, { zone: APP_TIMEZONE });
    if (!fechaServicio.isValid || fechaServicio.startOf('day') < now.startOf('day')) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'suplencia_notificacion_pendiente', 'suplencia_notificacion_actualizada_en', version
      );
      continue;
    }

    let quedanPendientes = false;
    const servicio = data.descripcion_servicio || 'Servicio';
    const fechaTexto = formatoFecha(fechaServicio);
    for (const miembro of equipo) {
      const uid = String(miembro?.id_usuario || '').trim();
      if (!miembro?.suplencia_solicitada || !uid) continue;
      // El mapa de timestamps lo escribe el servidor. Tiene prioridad sobre
      // la fecha local del navegador que puede tener el reloj desajustado.
      const eventoMs = toMillis(data.suplencias_solicitadas_en?.[uid])
        ?? toMillis(miembro.suplencia_solicitada_en);
      if (eventoMs === null || eventoMs <= initializedAtMs) continue;

      const eventKey = `suplencia|${docSnap.id}|${uid}|${eventoMs}`;
      if (await eventoYaCompletado(eventKey)) continue;

      if (operadores === null) {
        const operadoresSnap = await db.collection('usuarios').where('es_operador', '==', true).get();
        operadores = operadoresSnap.docs.map(userSnap => {
          const usuario = userSnap.data() || {};
          return {
            uid: userSnap.id,
            nombre: usuario.nombre_completo || 'Integrante',
            tokens: usuario.fcm_push_enabled === false
              ? []
              : [...new Set((Array.isArray(usuario.fcm_tokens) ? usuario.fcm_tokens : []).filter(Boolean))]
          };
        });
      }

      if (!operadores.length) {
        quedanPendientes = true;
        continue;
      }
      const sent = await enviarEventoUnico(eventKey, {
        title: '🔄 Solicitud de suplencia',
        body: `${miembro.nombre || 'Un integrante'} solicita suplencia para ${servicio} — ${fechaTexto}.`,
        type: 'solicitud_suplencia',
        extra: {
          horarioId: docSnap.id,
          solicitudId: `${docSnap.id}-${uid}-${eventoMs}`,
          integranteUid: uid
        }
      }, operadores);
      if (sent || await eventoYaCompletado(eventKey)) procesadas += sent ? 1 : 0;
      else quedanPendientes = true;
    }

    if (!quedanPendientes) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'suplencia_notificacion_pendiente', 'suplencia_notificacion_actualizada_en', version
      );
    }
  }
  return procesadas;
}

async function procesarCanciones(now, initializedAtMs) {
  const monthKeys = [numeroMesClave(now), mesSiguienteClave(now)];
  const snap = await db.collection('horarios_servicios')
    .where('canciones_notificacion_pendiente', '==', true)
    .get();
  if (snap.empty) return 0;

  const candidatos = snap.docs.filter(docSnap => monthKeys.includes(String(docSnap.data()?.mes_anio || '')));
  if (!candidatos.length) return 0;
  const mesesVisibles = await obtenerMesesConHorariosVisibles(monthKeys);
  const cacheUsuarios = new Map();
  let procesadas = 0;

  async function nombreUsuario(uid) {
    if (!uid) return 'El director/operador';
    if (cacheUsuarios.has(uid)) return cacheUsuarios.get(uid);
    const userSnap = await db.collection('usuarios').doc(uid).get();
    const nombre = userSnap.exists ? (userSnap.data()?.nombre_completo || 'El director/operador') : 'El director/operador';
    cacheUsuarios.set(uid, nombre);
    return nombre;
  }

  for (const docSnap of candidatos) {
    const data = docSnap.data() || {};
    const version = data.canciones_actualizadas_en;
    const updatedMs = toMillis(version);
    if (updatedMs === null || updatedMs <= initializedAtMs) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
      continue;
    }
    // El cambio queda pendiente mientras el mes esté oculto; al publicarlo
    // se notificará una sola vez sin releer todos los horarios cada cinco minutos.
    if (!mesesVisibles.has(String(data.mes_anio || ''))) continue;

    const info = parseMesAnio(data.mes_anio);
    const dia = Number(data.dia);
    const fechaServicio = info && Number.isInteger(dia)
      ? DateTime.fromObject({ year: info.anio, month: info.mes, day: dia }, { zone: APP_TIMEZONE }).startOf('day')
      : null;
    if (!fechaServicio?.isValid || fechaServicio < now.startOf('day')) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
      continue;
    }

    const ids = obtenerIdsEquipoNotificables(data.equipo);
    if (!ids.length) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
      continue;
    }
    const eventKey = `canciones|${docSnap.id}|${updatedMs}`;
    if (await eventoYaCompletado(eventKey)) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
      continue;
    }

    const actorUid = data.canciones_actualizadas_por || '';
    const actor = await nombreUsuario(actorUid);
    const destinatarios = await obtenerDestinatarios(ids, actorUid);
    if (!destinatarios.length) {
      await marcarEventoSinPendientes(eventKey, 'canciones_actualizadas');
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
      continue;
    }

    const sent = await enviarEventoUnico(eventKey, {
      title: '🎶 Repertorio actualizado',
      body: `${actor} actualizó las canciones para ${data.descripcion_servicio || 'el servicio'} — ${formatoFecha(fechaServicio)}.`,
      type: 'canciones_actualizadas',
      extra: { horarioId: docSnap.id, recordatorioId: `${docSnap.id}-${updatedMs}` }
    }, destinatarios);
    if (sent || await eventoYaCompletado(eventKey)) {
      if (sent) procesadas += 1;
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'canciones_notificacion_pendiente', 'canciones_actualizadas_en', version
      );
    }
  }
  return procesadas;
}

async function procesarActualizacionBiblioteca(initializedAtMs, configData = null, estadoRef, cacheHashes) {
  const data = configData && typeof configData === 'object' ? configData : {};
  const updatedMs = toMillis(data.biblioteca_actualizado_en);
  const revision = Number(data.biblioteca_revision || 0);
  if (!Number.isSafeInteger(revision) || revision < 1 || updatedMs === null || updatedMs <= initializedAtMs) return 0;

  const actorUid = String(data.biblioteca_actualizado_por || '').trim();
  const eventKey = `biblioteca_canciones|${revision}|${updatedMs}`;
  if (await eventoConfigCompletado(eventKey, estadoRef, cacheHashes)) return 0;

  let actor = 'Un director u operador';
  if (actorUid) {
    const actorSnap = await db.collection('usuarios').doc(actorUid).get();
    if (actorSnap.exists) actor = actorSnap.data()?.nombre_completo || actor;
  }

  const destinatarios = (await obtenerTodosDestinatarios()).filter(user => user.uid !== actorUid);
  // Si no existe ningún otro perfil, no dejar la revisión pendiente para
  // volver a leer toda la colección de usuarios en cada ejecución del cron.
  if (!destinatarios.length) {
    await marcarEventoSinPendientes(eventKey, 'biblioteca_canciones_actualizada');
    await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
    return 0;
  }

  const tipoCambio = String(data.biblioteca_lastChangeType || 'upsert').toLowerCase();
  const eliminado = tipoCambio === 'delete';
  const sent = await enviarEventoUnico(eventKey, {
    title: '🎶 Biblioteca de canciones actualizada',
    body: eliminado
      ? `${actor} actualizó la biblioteca de canciones. Se eliminó una canción del catálogo.`
      : `${actor} agregó o actualizó canciones en la biblioteca. Entra para consultar el repertorio disponible.`,
    type: 'biblioteca_canciones_actualizada',
    extra: {
      revisionBiblioteca: revision,
      cancionId: String(data.biblioteca_lastChangeId || ''),
      accion: eliminado ? 'delete' : 'upsert'
    }
  }, destinatarios);
  if (sent) await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
  return sent ? 1 : 0;
}

function momentosAvisoCalendario(fechaEvento, now) {
  if (!fechaEvento || !fechaEvento.isValid || !now || !now.isValid) return [];
  const afterOrAt = (hour, minute) =>
    now.hour > hour || (now.hour === hour && now.minute >= minute);
  const momentos = [];

  const diaAnterior = fechaEvento.minus({ days: 1 });
  if (now.hasSame(diaAnterior, 'day')) {
    // Dos recordatorios independientes el día anterior: mediodía y tarde.
    // Las claves de idempotencia separadas evitan duplicados de cada franja.
    if (afterOrAt(DAY_BEFORE_NOON_HOUR, DAY_BEFORE_NOON_MINUTE)) {
      momentos.push('dia_anterior_mediodia');
    }
    if (afterOrAt(DAY_BEFORE_HOUR, DAY_BEFORE_MINUTE)) {
      momentos.push('dia_anterior');
    }
  }
  if (now.hasSame(fechaEvento, 'day') && afterOrAt(SAME_DAY_HOUR, SAME_DAY_MINUTE)) {
    momentos.push('mismo_dia');
  }
  return momentos;
}

function fechasRecordatoriosCercanos(now) {
  return [...new Set([now.toISODate(), now.plus({ days: 1 }).toISODate()].filter(Boolean))];
}

function claveRecordatorioUsuario(uid, fechaISO, modo) {
  return `${String(uid || '').trim()}|${String(fechaISO || '').trim()}|${String(modo || '').trim()}`;
}

async function limpiarBanderaPendienteSiVersionCoincide(ref, campoBandera, campoVersion, versionEsperada) {
  const versionEsperadaMs = toMillis(versionEsperada);
  if (versionEsperadaMs === null) return false;
  return db.runTransaction(async transaction => {
    const snap = await transaction.get(ref);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    if (data[campoBandera] !== true) return false;
    const versionActualMs = toMillis(data[campoVersion]);
    // No limpiar una solicitud que se haya vuelto a crear mientras se procesaba
    // la anterior. El timestamp de versión cambia en cada escritura del frontend.
    if (versionActualMs !== versionEsperadaMs) return false;
    transaction.update(ref, { [campoBandera]: false });
    return true;
  });
}

async function eventoConfigCompletado(eventKey, estadoRef, cacheHashes) {
  const hash = hashEventKey(eventKey);
  if (cacheHashes?.has(hash)) return true;
  if (!await eventoYaCompletado(eventKey)) return false;
  await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
  return true;
}

async function marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes) {
  const hash = hashEventKey(eventKey);
  if (cacheHashes?.has(hash)) return;

  // Guardar las huellas en una matriz acotada evita crear cientos o miles de
  // campos independientes en el documento de configuración. El límite deja
  // margen amplio para todos los avisos de configuración recientes.
  await db.runTransaction(async transaction => {
    const snap = await transaction.get(estadoRef);
    const data = snap.exists ? (snap.data() || {}) : {};
    const anteriores = Array.isArray(data.eventos_config_completados)
      ? data.eventos_config_completados.filter(valor => typeof valor === 'string')
      : [];
    const unicos = [...new Set([...anteriores, hash])].slice(-500);
    transaction.set(estadoRef, { eventos_config_completados: unicos }, { merge: true });
  });
  cacheHashes?.add(hash);
}

async function obtenerMesesConHorariosVisibles(monthKeys = []) {
  const claves = [...new Set((monthKeys || []).map(key => String(key || '').trim()).filter(Boolean))];
  if (!claves.length) return new Set();
  const refs = claves.map(key => db.collection('publicaciones_horarios').doc(key));
  const snapshots = await db.getAll(...refs);
  const visibles = new Set();
  snapshots.forEach((snapshot, index) => {
    if (!snapshot.exists) return;
    const data = snapshot.data() || {};
    if (data.visible === true) visibles.add(String(data.mes_anio || claves[index]));
  });
  return visibles;
}

async function procesarAsignaciones(now) {
  const fechas = fechasRecordatoriosCercanos(now);
  const snap = await db.collection('horarios_servicios').where('fecha_servicio', 'in', fechas).get();
  if (snap.empty) return 0;

  const meses = [...new Set(snap.docs.map(docSnap => String(docSnap.data()?.mes_anio || '')).filter(Boolean))];
  const mesesVisibles = await obtenerMesesConHorariosVisibles(meses);
  let procesadas = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    if (!mesesVisibles.has(String(data.mes_anio || ''))) continue;
    if (data.actualizado_por_reinicio_disponibilidad === true) continue;

    const fechaISO = String(data.fecha_servicio || '').trim();
    const fechaServicio = DateTime.fromISO(fechaISO, { zone: APP_TIMEZONE }).startOf('day');
    if (!fechaServicio.isValid || !fechas.includes(fechaISO)) continue;

    const modos = momentosAvisoCalendario(fechaServicio, now);
    if (!modos.length) continue;
    const ids = obtenerIdsEquipoNotificables(data.equipo);
    if (!ids.length) continue;

    const fechaTexto = formatoFecha(fechaServicio);
    const servicio = data.descripcion_servicio || 'el servicio';
    const yaEnviados = new Set(Array.isArray(data.recordatorios_enviados) ? data.recordatorios_enviados : []);
    const nuevosMarcadores = [];

    for (const modo of modos) {
      const esDiaAnterior = modo !== 'mismo_dia';
      const title = esDiaAnterior ? '📅 Mañana tienes asignación' : '📅 Hoy tienes asignación';
      const body = `${esDiaAnterior ? 'Mañana tienes asignación' : 'Hoy tienes asignación'} para el ${fechaTexto} en ${servicio}.`;
      const tipo = modo === 'dia_anterior_mediodia'
        ? 'asignacion_dia_anterior_mediodia'
        : modo === 'dia_anterior'
          ? 'asignacion_dia_anterior'
          : 'asignacion_mismo_dia';

      for (const uid of ids) {
        const marca = claveRecordatorioUsuario(uid, fechaISO, modo);
        if (yaEnviados.has(marca)) continue;
        const eventKey = `asignacion_recordatorio|${docSnap.id}|${uid}|${fechaISO}|${modo}`;
        if (await eventoYaCompletado(eventKey)) {
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
          continue;
        }
        const destinatarios = await obtenerDestinatarios([uid]);
        if (!destinatarios.length) {
          await marcarEventoSinPendientes(eventKey, tipo);
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
          continue;
        }
        const sent = await enviarEventoUnico(eventKey, {
          title,
          body,
          type: tipo,
          extra: { horarioId: docSnap.id, uid, fechaServicio: fechaISO, momento: modo }
        }, destinatarios);
        if (sent) {
          procesadas += 1;
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
        }
      }
    }
    if (nuevosMarcadores.length) {
      await docSnap.ref.update({ recordatorios_enviados: FieldValue.arrayUnion(...nuevosMarcadores) });
    }
  }
  return procesadas;
}

async function procesarAsignacionesOracion(now) {
  const fechas = fechasRecordatoriosCercanos(now);
  const snap = await db.collection('asignaciones_oracion').where('fecha', 'in', fechas).get();
  let procesadas = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    const uid = String(data.id_usuario || '').trim();
    const fechaTextoISO = String(data.fecha || '').trim();
    if (!uid || !fechas.includes(fechaTextoISO)) continue;
    const fechaOracion = DateTime.fromISO(fechaTextoISO, { zone: APP_TIMEZONE }).startOf('day');
    if (!fechaOracion.isValid) continue;

    const modos = momentosAvisoCalendario(fechaOracion, now);
    if (!modos.length) continue;
    const fechaLegible = formatoFecha(fechaOracion);
    const yaEnviados = new Set(Array.isArray(data.recordatorios_enviados) ? data.recordatorios_enviados : []);
    const nuevosMarcadores = [];

    for (const modo of modos) {
      const marca = claveRecordatorioUsuario(uid, fechaTextoISO, modo);
      if (yaEnviados.has(marca)) continue;
      const esDiaAnterior = modo !== 'mismo_dia';
      const tipo = modo === 'dia_anterior_mediodia'
        ? 'oracion_dia_anterior_mediodia'
        : modo === 'dia_anterior'
          ? 'oracion_dia_anterior'
          : 'oracion_mismo_dia';
      const eventKey = `oracion_recordatorio|${docSnap.id}|${uid}|${fechaTextoISO}|${modo}`;
      if (await eventoYaCompletado(eventKey)) {
        nuevosMarcadores.push(marca);
        yaEnviados.add(marca);
        continue;
      }
      const destinatarios = await obtenerDestinatarios([uid]);
      if (!destinatarios.length) {
        await marcarEventoSinPendientes(eventKey, tipo);
        nuevosMarcadores.push(marca);
        yaEnviados.add(marca);
        continue;
      }
      const sent = await enviarEventoUnico(eventKey, {
        title: esDiaAnterior ? '🎙️ Mañana te corresponde la oración' : '🎙️ Hoy te corresponde la oración',
        body: `${esDiaAnterior ? 'Mañana' : 'Hoy'} te corresponde enviar el audio de oración al grupo (${fechaLegible}).`,
        type: tipo,
        extra: { oracionId: docSnap.id, uid, fecha: fechaTextoISO, momento: modo }
      }, destinatarios);
      if (sent) {
        procesadas += 1;
        nuevosMarcadores.push(marca);
        yaEnviados.add(marca);
      }
    }
    if (nuevosMarcadores.length) {
      await docSnap.ref.update({ recordatorios_enviados: FieldValue.arrayUnion(...nuevosMarcadores) });
    }
  }
  return procesadas;
}

async function procesarEnsayos(now) {
  const fechas = fechasRecordatoriosCercanos(now);
  const snap = await db.collection('ensayos_servicios').where('fecha_ensayo', 'in', fechas).get();
  if (snap.empty) return 0;

  const mesesServicio = [...new Set(snap.docs.map(docSnap => String(docSnap.data()?.mes_anio || '')).filter(Boolean))];
  const mesesVisibles = await obtenerMesesConHorariosVisibles(mesesServicio);
  let procesadas = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    if (!mesesVisibles.has(String(data.mes_anio || ''))) continue;
    const ensayoDt = fechaEnsayo(data);
    if (!ensayoDt || ensayoDt <= now || !fechas.includes(ensayoDt.toISODate())) continue;
    const modos = momentosAvisoCalendario(ensayoDt, now);
    if (!modos.length) continue;

    const yaEnviados = new Set(Array.isArray(data.recordatorios_enviados) ? data.recordatorios_enviados : []);

    const serviceKey = data.dia_servicio;
    let horario = null;
    if (data.horario_id) {
      const horarioSnap = await db.collection('horarios_servicios').doc(String(data.horario_id)).get();
      if (horarioSnap.exists) {
        const horarioData = horarioSnap.data() || {};
        if (String(horarioData.mes_anio || '') === String(data.mes_anio || '')
            && Number(horarioData.dia) === Number(serviceKey)) horario = horarioSnap;
      }
    } else {
      const serviceSnap = await db.collection('horarios_servicios')
        .where('mes_anio', '==', data.mes_anio)
        .where('dia', '==', Number(serviceKey))
        .get();
      if (!serviceSnap.empty) {
        const nombreEsperado = String(data.nombre_servicio || '').trim().toLocaleLowerCase('es');
        const coincidencias = nombreEsperado
          ? serviceSnap.docs.filter(doc => String(doc.data()?.descripcion_servicio || '').trim().toLocaleLowerCase('es') === nombreEsperado)
          : [];
        horario = coincidencias.length === 1
          ? coincidencias[0]
          : (!nombreEsperado && serviceSnap.size === 1 ? serviceSnap.docs[0] : null);
      }
    }

    if (!horario) {
      console.warn(`[NOTIFICACIONES] No se pudo identificar el servicio correcto para el ensayo ${docSnap.id}; no se enviará a un equipo ambiguo.`);
      continue;
    }
    const horarioData = horario.data() || {};
    const ids = obtenerIdsEquipoNotificables(horarioData.equipo);
    if (!ids.length) continue;
    const modosPendientes = modos.filter(modo =>
      ids.some(uid => !yaEnviados.has(claveRecordatorioUsuario(uid, ensayoDt.toISODate(), modo)))
    );
    if (!modosPendientes.length) continue;

    const infoServicio = parseMesAnio(data.mes_anio);
    const diaServicio = Number(serviceKey);
    const fechaServicio = infoServicio && Number.isInteger(diaServicio)
      ? DateTime.fromObject({ year: infoServicio.anio, month: infoServicio.mes, day: diaServicio }, { zone: APP_TIMEZONE })
      : null;
    const fechaServicioTexto = fechaServicio?.isValid ? formatoFecha(fechaServicio) : `día ${serviceKey}`;
    const fechaEnsayoTexto = formatoFecha(ensayoDt);
    const nuevosMarcadores = [];

    for (const modo of modosPendientes) {
      const esDiaAnterior = modo !== 'mismo_dia';
      const title = esDiaAnterior ? '🎵 Mañana tienes ensayo' : '🎵 Hoy tienes ensayo';
      const body = `${esDiaAnterior ? 'Mañana tienes ensayo' : 'Hoy tienes ensayo'} para el servicio del ${fechaServicioTexto}. El ensayo es el ${fechaEnsayoTexto} a las ${data.hora_ensayo || 'hora pendiente'}.`;
      const tipo = modo === 'dia_anterior_mediodia'
        ? 'aviso_ensayo_dia_anterior_mediodia'
        : modo === 'dia_anterior'
          ? 'aviso_ensayo_dia_anterior'
          : 'aviso_ensayo_mismo_dia';

      for (const uid of ids) {
        const marca = claveRecordatorioUsuario(uid, ensayoDt.toISODate(), modo);
        if (yaEnviados.has(marca)) continue;
        const eventKey = `ensayo_recordatorio|${docSnap.id}|${uid}|${ensayoDt.toISODate()}|${modo}`;
        if (await eventoYaCompletado(eventKey)) {
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
          continue;
        }
        const destinatarios = await obtenerDestinatarios([uid]);
        if (!destinatarios.length) {
          await marcarEventoSinPendientes(eventKey, tipo);
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
          continue;
        }
        const sent = await enviarEventoUnico(eventKey, {
          title,
          body,
          type: tipo,
          extra: { horarioId: horario.id, ensayoId: docSnap.id, uid, momento: modo, fechaEnsayo: ensayoDt.toISODate() }
        }, destinatarios);
        if (sent) {
          procesadas += 1;
          nuevosMarcadores.push(marca);
          yaEnviados.add(marca);
        }
      }
    }
    if (nuevosMarcadores.length) {
      await docSnap.ref.update({ recordatorios_enviados: FieldValue.arrayUnion(...nuevosMarcadores) });
    }
  }
  return procesadas;
}

async function procesarSolicitudRecordatorioDisponibilidad(solicitudSnap, solicitud, now) {
  const solicitudRef = solicitudSnap.ref;
  const mesClave = String(solicitud.mes_anio || '').trim();
  const info = parseMesAnio(mesClave);
  if (!info || !Number.isInteger(info.anio) || info.anio < 2000 || info.anio > 2200) {
    await solicitudRef.update({
      estado: 'error',
      error: 'La solicitud de disponibilidad contiene un mes inválido.',
      procesado_en: FieldValue.serverTimestamp()
    });
    return true;
  }
  const inicioMes = DateTime.fromObject({ year: info.anio, month: info.mes, day: 1 }, { zone: APP_TIMEZONE }).startOf('day');
  if (!inicioMes.isValid || inicioMes.endOf('month') < now.startOf('day')) {
    await solicitudRef.update({
      estado: 'expirado',
      error: 'El mes de disponibilidad ya terminó.',
      procesado_en: FieldValue.serverTimestamp()
    });
    return true;
  }
  const mesesPermitidos = new Set([numeroMesClave(now), mesSiguienteClave(now)]);
  if (!mesesPermitidos.has(mesClave)) {
    await solicitudRef.update({
      estado: 'error',
      error: 'Solo se permiten recordatorios del mes actual o del siguiente.',
      procesado_en: FieldValue.serverTimestamp()
    });
    return true;
  }

  const destinatarios = await obtenerDestinatariosPendientesDisponibilidad(mesClave);

  if (!destinatarios.length) {
    await solicitudRef.update({
      estado: 'sin_pendientes',
      destinatarios: 0,
      error: FieldValue.delete(),
      procesado_en: FieldValue.serverTimestamp()
    });
    return true;
  }

  const nombreMes = inicioMes.setLocale('es').toFormat("LLLL 'de' yyyy");
  const eventKey = `recordatorio_disponibilidad_manual|${solicitudSnap.id}|${mesClave}`;
  const notification = {
    title: '🗓️ Recordatorio de disponibilidad',
    body: `Aún no has enviado tu disponibilidad de ${nombreMes}. Entra en A.S.A.F. y completa el formulario para que puedan organizar los horarios.`,
    type: 'recordatorio_disponibilidad_manual',
    extra: {
      mes_anio: mesClave,
      solicitudId: solicitudSnap.id,
      recordatorioTipo: 'disponibilidad'
    }
  };
  const enviado = await enviarEventoUnico(eventKey, notification, destinatarios);
  const completado = enviado || await eventoYaCompletado(eventKey);
  if (completado) {
    await solicitudRef.update({
      estado: 'enviado',
      destinatarios: destinatarios.length,
      error: FieldValue.delete(),
      ultimo_error: FieldValue.delete(),
      procesado_en: FieldValue.serverTimestamp(),
      ultimo_intento_en: FieldValue.serverTimestamp()
    });
  } else {
    await solicitudRef.update({
      estado: 'pendiente',
      destinatarios: destinatarios.length,
      intentos: FieldValue.increment(1),
      ultimo_error: 'No se completó la entrega a todos los integrantes; se reintentará.',
      ultimo_intento_en: FieldValue.serverTimestamp()
    });
  }
  return true;
}

async function procesarRecordatoriosManuales(now) {
  // Leer todas las solicitudes pendientes evita que una tanda antigua con errores
  // deje solicitudes más recientes esperando indefinidamente detrás del límite.
  const solicitudesSnap = await db.collection('solicitudes_recordatorio_horario')
    .where('estado', '==', 'pendiente')
    .get();
  let procesadas = 0;

  for (const solicitudSnap of solicitudesSnap.docs) {
    const solicitud = solicitudSnap.data() || {};
    const solicitudRef = solicitudSnap.ref;
    const horarioId = String(solicitud.horario_id || '').trim();
    try {
      if (solicitud.tipo_solicitud === 'disponibilidad') {
        await procesarSolicitudRecordatorioDisponibilidad(solicitudSnap, solicitud, now);
        procesadas += 1;
        continue;
      }
      if (!horarioId) {
        await solicitudRef.update({
          estado: 'error',
          error: 'La solicitud no contiene horario_id.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }

      const horarioSnap = await db.collection('horarios_servicios').doc(horarioId).get();
      if (!horarioSnap.exists) {
        await solicitudRef.update({
          estado: 'error',
          error: 'El horario solicitado ya no existe.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }

      const horario = horarioSnap.data() || {};
      const mesHorario = String(horario.mes_anio || '').trim();
      const publicacionSnap = mesHorario
        ? await db.collection('publicaciones_horarios').doc(mesHorario).get()
        : null;
      if (!publicacionSnap?.exists || publicacionSnap.data()?.visible !== true) {
        await solicitudRef.update({
          estado: 'no_publicado',
          error: 'El horario ya no está publicado; no se enviaron recordatorios.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }
      const info = parseMesAnio(horario.mes_anio);
      const dia = Number(horario.dia);
      if (!info || !Number.isInteger(dia)) {
        await solicitudRef.update({
          estado: 'error',
          error: 'El horario tiene una fecha inválida.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }
      const fechaServicio = DateTime.fromObject({ year: info.anio, month: info.mes, day: dia }, { zone: APP_TIMEZONE }).startOf('day');
      if (!fechaServicio.isValid) {
        await solicitudRef.update({
          estado: 'error',
          error: 'No se pudo interpretar la fecha del servicio.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }
      if (fechaServicio < now.startOf('day')) {
        await solicitudRef.update({
          estado: 'expirado',
          error: 'El servicio ya pasó; no se envió un recordatorio atrasado.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }

      const ids = obtenerIdsEquipoNotificables(horario.equipo);
      if (!ids.length) {
        await solicitudRef.update({
          estado: 'sin_destinatarios',
          error: 'El horario no tiene integrantes asignados.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }
      const destinatarios = await obtenerDestinatarios(ids);
      if (!destinatarios.length) {
        await solicitudRef.update({
          estado: 'sin_destinatarios',
          error: 'No se encontraron perfiles para los integrantes asignados.',
          procesado_en: FieldValue.serverTimestamp()
        });
        continue;
      }

      const fechaTexto = formatoFecha(fechaServicio);
      const servicio = String(horario.descripcion_servicio || 'el servicio');
      const eventKey = `recordatorio_manual_horario|${solicitudSnap.id}|${horarioId}`;
      const notification = {
        title: '🔔 Recordatorio del servicio',
        body: `Recuerda que estás asignado a ${servicio} el ${fechaTexto}. Entra en Oasis App para consultar los detalles de tu horario.`,
        type: 'recordatorio_servicio_manual',
        extra: {
          horarioId,
          recordatorioId: solicitudSnap.id,
          solicitudId: solicitudSnap.id,
          mes_anio: String(horario.mes_anio || ''),
          dia: String(dia)
        }
      };

      const enviado = await enviarEventoUnico(eventKey, notification, destinatarios);
      const completado = enviado || await eventoYaCompletado(eventKey);
      if (completado) {
        await solicitudRef.update({
          estado: 'enviado',
          destinatarios: destinatarios.length,
          error: FieldValue.delete(),
          procesado_en: FieldValue.serverTimestamp(),
          ultimo_intento_en: FieldValue.serverTimestamp()
        });
        procesadas += 1;
      } else {
        await solicitudRef.update({
          estado: 'pendiente',
          intentos: FieldValue.increment(1),
          ultimo_error: 'La entrega no se completó; se volverá a intentar automáticamente.',
          ultimo_intento_en: FieldValue.serverTimestamp()
        });
      }
    } catch (error) {
      console.error(`[NOTIFICACIONES] No se pudo procesar el recordatorio manual ${solicitudSnap.id}:`, error);
      await solicitudRef.update({
        estado: 'pendiente',
        intentos: FieldValue.increment(1),
        ultimo_error: String(error?.message || error).slice(0, 500),
        ultimo_intento_en: FieldValue.serverTimestamp()
      }).catch(updateError => {
        console.warn(`[NOTIFICACIONES] No se pudo guardar el estado de la solicitud ${solicitudSnap.id}: ${updateError.message}`);
      });
    }
  }
  return procesadas;
}

async function procesarPublicacionHorarios(initializedAtMs) {
  const snap = await db.collection('publicaciones_horarios')
    .where('notificacion_publicacion_pendiente', '==', true)
    .get();
  let procesadas = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    const mesClave = String(data.mes_anio || docSnap.id);
    const version = data.visible_en;
    const visibleMs = toMillis(version);
    if (data.visible !== true || visibleMs === null || visibleMs <= initializedAtMs) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'notificacion_publicacion_pendiente', 'visible_en', version
      );
      continue;
    }

    const eventKey = `horarios_visibles|${mesClave}|${visibleMs}`;
    if (await eventoYaCompletado(eventKey)) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'notificacion_publicacion_pendiente', 'visible_en', version
      );
      continue;
    }

    // Comprobar que el operador no haya ocultado el mes mientras se preparaba el aviso.
    const estadoActual = await docSnap.ref.get();
    const estadoActualData = estadoActual.data() || {};
    if (!estadoActual.exists || estadoActualData.visible !== true || toMillis(estadoActualData.visible_en) !== visibleMs) {
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'notificacion_publicacion_pendiente', 'visible_en', version
      );
      continue;
    }

    const info = parseMesAnio(mesClave);
    const mesTexto = info
      ? DateTime.fromObject({ year: info.anio, month: info.mes, day: 1 }, { zone: APP_TIMEZONE }).setLocale('es').toFormat("LLLL 'de' yyyy")
      : mesClave;
    const destinatarios = await obtenerTodosDestinatarios();
    if (!destinatarios.length) {
      await marcarEventoSinPendientes(eventKey, 'horarios_visibles');
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'notificacion_publicacion_pendiente', 'visible_en', version
      );
      continue;
    }
    const sent = await enviarEventoUnico(eventKey, {
      title: '📅 ¡Los horarios ya están visibles!',
      body: `Los horarios de ${mesTexto} ya están visibles. Entra en Oasis App para consultar tus asignaciones y ensayos.`,
      type: 'horarios_visibles',
      extra: { mes_anio: mesClave, publicacionId: `${mesClave}-${visibleMs}` }
    }, destinatarios);
    if (sent || await eventoYaCompletado(eventKey)) {
      if (sent) procesadas += 1;
      await limpiarBanderaPendienteSiVersionCoincide(
        docSnap.ref, 'notificacion_publicacion_pendiente', 'visible_en', version
      );
    }
  }
  return procesadas;
}

async function procesarAperturasDisponibilidad(now, initializedAtMs, data = {}, estadoRef, cacheHashes) {
  const estadosManuales = data.disponibilidades_control_manual && typeof data.disponibilidades_control_manual === 'object'
    ? data.disponibilidades_control_manual
    : {};
  const plazos = data.plazos_disponibilidad && typeof data.plazos_disponibilidad === 'object'
    ? data.plazos_disponibilidad
    : {};
  const mesesObjetivo = [now, now.plus({ months: 1 })];
  let procesadas = 0;

  for (const mes of mesesObjetivo) {
    const mesClave = numeroMesClave(mes);
    const plazo = plazos[mesClave] || {};
    const inicio = String(plazo.inicio || '');
    const limite = String(plazo.limite || '');
    const inicioDate = /^\d{4}-\d{2}-\d{2}$/.test(inicio) ? DateTime.fromISO(inicio, { zone: APP_TIMEZONE }) : null;
    const limiteDate = /^\d{4}-\d{2}-\d{2}$/.test(limite) ? DateTime.fromISO(limite, { zone: APP_TIMEZONE }) : null;
    const plazoAutomaticoValido = !!inicioDate?.isValid && !!limiteDate?.isValid && inicio <= limite;
    if (plazoAutomaticoValido) continue;

    let estado = estadosManuales[mesClave] || null;
    let openedMs = toMillis(estado?.abierto_en);
    let esEstadoLegacy = false;
    if (!estado && mesClave === mesSiguienteClave(now)
        && data.siguiente_mes_abierto === true
        && (!data.siguiente_mes_abierto_para || String(data.siguiente_mes_abierto_para) === mesClave)) {
      estado = { abierto: true };
      openedMs = toMillis(data.siguiente_mes_abierto_en);
      esEstadoLegacy = true;
    }
    if (estado?.abierto !== true || openedMs === null || openedMs <= initializedAtMs) continue;

    const eventKey = esEstadoLegacy
      ? `disponibilidad_mes_siguiente|${mesClave}|${openedMs}`
      : `disponibilidad_manual_abierta|${mesClave}|${openedMs}`;
    if (await eventoConfigCompletado(eventKey, estadoRef, cacheHashes)) continue;
    const destinatarios = await obtenerDestinatariosPendientesDisponibilidad(mesClave);
    if (!destinatarios.length) {
      await marcarEventoSinPendientes(eventKey, 'disponibilidad_manual_abierta');
      await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
      continue;
    }
    const sent = await enviarEventoUnico(eventKey, {
      title: '🗓️ Disponibilidades abiertas',
      body: `Ya puedes llenar tu disponibilidad para ${mes.setLocale('es').toFormat("LLLL 'de' yyyy")}.`,
      type: 'disponibilidad_manual_abierta',
      extra: { mes_anio: mesClave }
    }, destinatarios);
    if (sent) {
      procesadas += 1;
      await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
    }
  }
  return procesadas;
}

async function procesarAvisosPlazoDisponibilidad(now, data = {}, estadoRef, cacheHashes) {
  const plazos = data.plazos_disponibilidad;
  if (!plazos || typeof plazos !== 'object') return 0;

  const hoy = now.toISODate();
  const mesesGestionables = new Set([numeroMesClave(now), mesSiguienteClave(now)]);
  let procesadas = 0;
  for (const [mesClave, plazo] of Object.entries(plazos)) {
    if (!mesesGestionables.has(String(mesClave))) continue;
    const inicioTexto = String(plazo?.inicio || '');
    const limiteTexto = String(plazo?.limite || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(inicioTexto)
        || !/^\d{4}-\d{2}-\d{2}$/.test(limiteTexto)
        || inicioTexto > limiteTexto) continue;

    const inicio = DateTime.fromISO(inicioTexto, { zone: APP_TIMEZONE });
    const limite = DateTime.fromISO(limiteTexto, { zone: APP_TIMEZONE });
    const infoMes = parseMesAnio(mesClave);
    if (!inicio.isValid || !limite.isValid || !infoMes) continue;
    const nombreMes = DateTime.fromObject({ year: infoMes.anio, month: infoMes.mes, day: 1 }, { zone: APP_TIMEZONE })
      .setLocale('es').toFormat("LLLL 'de' yyyy");
    const fechaLimiteBonita = limite.setLocale('es').toFormat("d 'de' LLLL");
    const recordatorios = [
      { momento: 'apertura', fecha: inicioTexto, title: '🗓️ Disponibilidades abiertas', body: `Ya se abrió el plazo para llenar tu disponibilidad de ${nombreMes}. Puedes enviarla desde el ${inicio.setLocale('es').toFormat("d 'de' LLLL")} hasta el ${fechaLimiteBonita}.`, type: 'disponibilidad_plazo_abierto' },
      { momento: 'dos_dias', fecha: limite.minus({ days: 2 }).toISODate(), title: '⏳ Quedan 2 días para llenar la disponibilidad', body: `Quedan 2 días para llenar tu disponibilidad de ${nombreMes}. El plazo cierra el ${fechaLimiteBonita}.`, type: 'disponibilidad_plazo_dos_dias' },
      { momento: 'un_dia', fecha: limite.minus({ days: 1 }).toISODate(), title: '⚠️ Solo queda 1 día', body: `Solo queda 1 día para llenar tu disponibilidad de ${nombreMes}. Recuerda enviarla antes de que termine el día ${fechaLimiteBonita}.`, type: 'disponibilidad_plazo_un_dia' },
      { momento: 'cierre_hoy', fecha: limiteTexto, title: '🔔 Hoy cierran las disponibilidades', body: `Hoy cierra el plazo para llenar tu disponibilidad de ${nombreMes}. Envíala hoy antes de que termine el día.`, type: 'disponibilidad_plazo_cierre_hoy' },
      { momento: 'cerrado', fecha: limite.plus({ days: 1 }).toISODate(), title: '⛔ Plazo de disponibilidad cerrado', body: `El plazo para llenar la disponibilidad de ${nombreMes} cerró el ${fechaLimiteBonita}. Ya no se pueden enviar cambios.`, type: 'disponibilidad_plazo_cerrado' }
    ];

    for (const aviso of recordatorios) {
      const aperturaDentroDelPlazo = aviso.momento === 'apertura' && hoy >= inicioTexto && hoy <= limiteTexto;
      const cierrePendiente = aviso.momento === 'cerrado' && hoy >= aviso.fecha;
      if (aviso.momento === 'apertura' ? !aperturaDentroDelPlazo : aviso.momento === 'cerrado' ? !cierrePendiente : hoy !== aviso.fecha) continue;

      const eventKey = `disponibilidad_plazo|${mesClave}|${aviso.momento}|${inicioTexto}|${limiteTexto}`;
      if (await eventoConfigCompletado(eventKey, estadoRef, cacheHashes)) continue;
      const destinatarios = await obtenerDestinatariosPendientesDisponibilidad(mesClave);
      if (!destinatarios.length) {
        await marcarEventoSinPendientes(eventKey, aviso.type);
        await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
        continue;
      }
      const sent = await enviarEventoUnico(eventKey, {
        title: aviso.title,
        body: aviso.body,
        type: aviso.type,
        extra: { mes_anio: mesClave, fecha_inicio: inicioTexto, fecha_limite: limiteTexto }
      }, destinatarios);
      if (sent) {
        procesadas += 1;
        await marcarEventoConfigCompletado(eventKey, estadoRef, cacheHashes);
      }
    }
  }
  return procesadas;
}

async function ejecutarMigracionNotificaciones(now, initializedAtMs, estadoRef) {
  const estadoSnap = await estadoRef.get();
  const estadoData = estadoSnap.data() || {};
  if (estadoData.migracion_fechas_notificaciones_v1_completada === true) return false;

  const monthKeys = [...new Set([numeroMesClave(now), mesSiguienteClave(now)])];
  const [horariosSnaps, ensayosSnaps, publicacionesSnap] = await Promise.all([
    Promise.all(monthKeys.map(key => db.collection('horarios_servicios').where('mes_anio', '==', key).get())),
    Promise.all(monthKeys.map(key => db.collection('ensayos_servicios').where('mes_anio', '==', key).get())),
    db.collection('publicaciones_horarios').where('visible', '==', true).get()
  ]);

  const cambios = new Map();
  const hoyISO = now.toISODate();
  for (const snap of horariosSnaps) {
    for (const docSnap of snap.docs) {
      const data = docSnap.data() || {};
      const patch = {};
      const info = parseMesAnio(data.mes_anio);
      const dia = Number(data.dia);
      if (info && Number.isInteger(dia)) {
        const fecha = DateTime.fromObject({ year: info.anio, month: info.mes, day: dia }, { zone: APP_TIMEZONE });
        if (fecha.isValid) {
          const fechaISO = fecha.toISODate();
          if (String(data.fecha_servicio || '') !== fechaISO) patch.fecha_servicio = fechaISO;
        }
      }

      if (data.canciones_notificacion_pendiente === undefined) {
        const updatedMs = toMillis(data.canciones_actualizadas_en);
        const fechaServicio = String(patch.fecha_servicio || data.fecha_servicio || '');
        if (updatedMs !== null && updatedMs > initializedAtMs && fechaServicio >= hoyISO) {
          patch.canciones_notificacion_pendiente = true;
        }
      }

      if (data.suplencia_notificacion_pendiente === undefined) {
        const equipo = Array.isArray(data.equipo) ? data.equipo : [];
        const tieneSolicitudReciente = equipo.some(miembro => {
          const uid = String(miembro?.id_usuario || '').trim();
          if (!uid || miembro?.suplencia_solicitada !== true) return false;
          const fechaEvento = toMillis(data.suplencias_solicitadas_en?.[uid])
            ?? toMillis(miembro.suplencia_solicitada_en);
          return fechaEvento !== null && fechaEvento > initializedAtMs;
        });
        if (tieneSolicitudReciente) {
          patch.suplencia_notificacion_pendiente = true;
          patch.suplencia_notificacion_actualizada_en = FieldValue.serverTimestamp();
        }
      } else if (data.suplencia_notificacion_pendiente === true
          && !data.suplencia_notificacion_actualizada_en) {
        patch.suplencia_notificacion_actualizada_en = FieldValue.serverTimestamp();
      }
      if (Object.keys(patch).length) cambios.set(docSnap.ref.path, { ref: docSnap.ref, data: patch });
    }
  }

  for (const snap of ensayosSnaps) {
    for (const docSnap of snap.docs) {
      const data = docSnap.data() || {};
      const fechaActual = String(data.fecha_ensayo || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(fechaActual)) continue;
      const info = parseMesAnio(data.mes_anio_ensayo || data.mes_anio);
      const dia = Number(data.dia_ensayo);
      if (!info || !Number.isInteger(dia)) continue;
      const fecha = DateTime.fromObject({ year: info.anio, month: info.mes, day: dia }, { zone: APP_TIMEZONE });
      if (!fecha.isValid) continue;
      const existente = cambios.get(docSnap.ref.path) || { ref: docSnap.ref, data: {} };
      existente.data.fecha_ensayo = fecha.toISODate();
      cambios.set(docSnap.ref.path, existente);
    }
  }

  for (const docSnap of publicacionesSnap.docs) {
    const data = docSnap.data() || {};
    if (data.notificacion_publicacion_pendiente !== undefined) continue;
    const visibleMs = toMillis(data.visible_en);
    if (visibleMs !== null && visibleMs > initializedAtMs) {
      const existente = cambios.get(docSnap.ref.path) || { ref: docSnap.ref, data: {} };
      existente.data.notificacion_publicacion_pendiente = true;
      cambios.set(docSnap.ref.path, existente);
    }
  }

  const entradas = [...cambios.values()];
  for (let offset = 0; offset < entradas.length; offset += 450) {
    const batch = db.batch();
    for (const item of entradas.slice(offset, offset + 450)) batch.update(item.ref, item.data);
    await batch.commit();
  }

  await estadoRef.set({
    migracion_fechas_notificaciones_v1_completada: true,
    migracion_fechas_notificaciones_v1_en: FieldValue.serverTimestamp(),
    migracion_fechas_notificaciones_v1_documentos_actualizados: entradas.length
  }, { merge: true });
  console.log(`[NOTIFICACIONES] Migración de fechas y banderas completada: ${entradas.length} documentos actualizados.`);
  return true;
}

async function ejecutarRevision() {
  if (cronEnCurso) return;
  cronEnCurso = true;
  const inicio = DateTime.now().setZone(APP_TIMEZONE);

  try {
    const estado = await obtenerEstadoBackend();
    if (!estado.inicializado) {
      console.log('[NOTIFICACIONES] Primera ejecución: se creó la línea base. No se enviarán eventos antiguos.');
      await actualizarUltimaRevision(estado.ref);
      return;
    }

    const estadoSnap = await estado.ref.get();
    const estadoData = estadoSnap.data() || {};
    const initializedAtMs = toMillis(estadoData.inicializado_en) || 0;
    const eventosConfigCompletados = new Set([
      ...(Array.isArray(estadoData.eventos_config_completados) ? estadoData.eventos_config_completados : []),
      // Compatibilidad con las huellas de la revisión previa de esta auditoría.
      ...Object.keys(estadoData)
        .filter(key => key.startsWith('evento_config_') && estadoData[key] === true)
        .map(key => key.slice('evento_config_'.length))
    ].filter(valor => typeof valor === 'string'));

    // Completar una sola migración de los documentos existentes antes de pasar
    // a consultas por fecha y banderas pendientes. Es idempotente y por lotes.
    await ejecutarMigracionNotificaciones(inicio, initializedAtMs, estado.ref);

    // La configuración general se comparte para no leer el mismo documento
    // tres veces en cada ejecución del cron.
    const configGeneralSnap = await db.collection('configuracion').doc('general').get();
    const configGeneral = configGeneralSnap.exists ? (configGeneralSnap.data() || {}) : {};

    // Esperar a que terminen todos los procesadores aun cuando uno falle;
    // Promise.all rechaza en el primer error y podría cortar otros envíos al
    // salir del proceso puntual de GitHub Actions.
    const resultados = await Promise.allSettled([
      procesarSuplencias(inicio, initializedAtMs),
      procesarCanciones(inicio, initializedAtMs),
      procesarActualizacionBiblioteca(initializedAtMs, configGeneral, estado.ref, eventosConfigCompletados),
      procesarAsignaciones(inicio),
      procesarAsignacionesOracion(inicio),
      procesarEnsayos(inicio),
      procesarRecordatoriosManuales(inicio),
      procesarAperturasDisponibilidad(inicio, initializedAtMs, configGeneral, estado.ref, eventosConfigCompletados),
      procesarPublicacionHorarios(initializedAtMs),
      procesarAvisosPlazoDisponibilidad(inicio, configGeneral, estado.ref, eventosConfigCompletados)
    ]);
    const errores = resultados.filter(resultado => resultado.status === 'rejected');
    if (errores.length) {
      throw new AggregateError(
        errores.map(resultado => resultado.reason),
        `${errores.length} proceso(s) de notificación fallaron.`
      );
    }
    const [suplencias, canciones, biblioteca, asignaciones, oraciones, ensayos, recordatoriosManuales, aperturasDisponibilidad, publicacionHorarios, plazosDisponibilidad] = resultados.map(resultado => resultado.value);

    await actualizarUltimaRevision(estado.ref);
    console.log(`[NOTIFICACIONES] Revisión ${inicio.toFormat('yyyy-LL-dd HH:mm')} | suplencias=${suplencias} canciones=${canciones} biblioteca=${biblioteca} asignaciones=${asignaciones} oraciones=${oraciones} ensayos=${ensayos} recordatoriosManuales=${recordatoriosManuales} aperturasDisponibilidad=${aperturasDisponibilidad} publicacionHorarios=${publicacionHorarios} avisosPlazo=${plazosDisponibilidad}`);
  } catch (error) {
    console.error('[NOTIFICACIONES] Error durante la revisión:', error);
    // En GitHub Actions --once debe devolver un código distinto de cero si
    // Firestore/FCM fallan; de otro modo la ejecución aparece como exitosa.
    if (RUN_ONCE) throw error;
  } finally {
    cronEnCurso = false;
  }
}

if (RUN_ONCE) {
  // GitHub Actions ejecuta el programa como una tarea puntual.
  // Al terminar la revisión, el proceso sale para liberar el runner.
  ejecutarRevision()
    .then(() => process.exit(0))
    .catch(error => {
      console.error('[NOTIFICACIONES] Error inicial:', error);
      process.exit(1);
    });
} else {
  cron.schedule(CRON_SCHEDULE, ejecutarRevision, { timezone: APP_TIMEZONE });

  // Revisión de arranque sin bloquear el servidor. La línea base evita emitir
  // notificaciones históricas al instalar el backend por primera vez.
  ejecutarRevision().catch(error => console.error('[NOTIFICACIONES] Error inicial:', error));
}

function cierre() {
  console.log('[NOTIFICACIONES] Cerrando servidor...');
  if (!server) {
    process.exit(0);
    return;
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', cierre);
process.on('SIGINT', cierre);
