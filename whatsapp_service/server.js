const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 8086;
const SESSION_FILE = path.join(__dirname, 'studio_session.json');
const SENT_FILE = path.join(__dirname, 'sent_bookings.json');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

let sock = null;
let connectionStatus = 'init'; // 'init' | 'qr_ready' | 'connecting' | 'connected' | 'disconnected'
let qrImage = null;
let userInfo = null;
const sentLogs = [];
let pendingQueue = [];
let lastPollAt = null;
let lastPollError = null;
let pollInFlight = false;

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    // ignore corrupt local cache
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // ignore disk error
  }
}

let studioSession = readJsonSafe(SESSION_FILE, null);
let sentBookingIds = new Set(readJsonSafe(SENT_FILE, []));

function saveSentIds() {
  writeJsonSafe(SENT_FILE, Array.from(sentBookingIds).slice(-500));
}

function formatJid(number) {
  if (!number) return null;
  let clean = number.toString().replace(/\D/g, '');
  if (clean.length === 10 || clean.length === 11) {
    clean = '55' + clean;
  }
  return `${clean}@s.whatsapp.net`;
}

function interpolate(tpl, vars) {
  return String(tpl || '').replace(/\{([a-z0-9_]+)\}/gi, (_, k) => vars[k] ?? `{${k}}`);
}

function buildBookingMessage(appt, session) {
  const studio = session.studio || {};
  const tpl =
    session.confirmTemplate ||
    'Oi {cliente}! Seu agendamento no {profissional} foi confirmado para {data} às {horario} ({procedimentos}). Endereço: {endereco}.';
  const dateBR = String(appt.appointment_date || '').split('-').reverse().join('/');
  const procNames = Array.isArray(appt.items) && appt.items.length > 0
    ? appt.items.map((i) => i.subservice_name).join(', ')
    : 'Atendimento';

  return interpolate(tpl, {
    cliente: String(appt.client_name || 'Cliente').split(' ')[0],
    profissional: studio.business_name || studio.owner_name || 'MyRose',
    data: dateBR,
    horario: String(appt.start_time || '').slice(0, 5),
    procedimento: procNames,
    procedimentos: procNames,
    endereco: studio.address || 'Nosso estúdio',
    link: `https://myrose-app.pages.dev/agendar/${studio.booking_slug || ''}`,
  });
}

async function refreshSupabaseTokenIfNeeded() {
  if (!studioSession || !studioSession.supabaseUrl || !studioSession.anonKey || !studioSession.refreshToken) {
    return false;
  }
  try {
    const r = await fetch(`${studioSession.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        apikey: studioSession.anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: studioSession.refreshToken }),
    });
    if (!r.ok) return false;
    const data = await r.json();
    if (data.access_token) {
      studioSession.accessToken = data.access_token;
      if (data.refresh_token) studioSession.refreshToken = data.refresh_token;
      writeJsonSafe(SESSION_FILE, studioSession);
      return true;
    }
  } catch {
    // ignore refresh failure
  }
  return false;
}

async function fetchStudioAppointments() {
  if (!studioSession || !studioSession.supabaseUrl || !studioSession.accessToken || !studioSession.studio?.id) {
    return null;
  }
  const url =
    `${studioSession.supabaseUrl}/rest/v1/mr_appointments` +
    `?studio_id=eq.${encodeURIComponent(studioSession.studio.id)}` +
    `&status=neq.cancelado` +
    `&select=id,client_name,client_whatsapp,appointment_date,start_time,end_time,total_cents,status,created_at,items:mr_appointment_items(subservice_name)` +
    `&order=created_at.desc&limit=20`;

  const doFetch = () =>
    fetch(url, {
      headers: {
        apikey: studioSession.anonKey,
        Authorization: `Bearer ${studioSession.accessToken}`,
      },
    });

  let res = await doFetch();
  if (res.status === 401) {
    const refreshed = await refreshSupabaseTokenIfNeeded();
    if (refreshed) res = await doFetch();
  }
  if (!res.ok) {
    throw new Error(`Supabase HTTP ${res.status}`);
  }
  return await res.json();
}

async function pollNewAppointments() {
  if (pollInFlight || !studioSession) return;
  pollInFlight = true;
  try {
    const rows = await fetchStudioAppointments();
    lastPollAt = new Date().toISOString();
    lastPollError = null;
    if (!Array.isArray(rows)) return;

    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    const unnotified = rows.filter((a) => {
      if (!a.id || sentBookingIds.has(a.id)) return false;
      const createdMs = a.created_at ? Date.parse(a.created_at) : Date.now();
      return createdMs >= cutoffMs && String(a.client_whatsapp || '').replace(/\D/g, '').length >= 10;
    });

    pendingQueue = unnotified.map((a) => ({
      id: a.id,
      client_name: a.client_name,
      client_whatsapp: a.client_whatsapp,
      appointment_date: a.appointment_date,
      start_time: String(a.start_time || '').slice(0, 5),
      preview: buildBookingMessage(a, studioSession),
    }));

    if (unnotified.length === 0) return;

    if (!sock || connectionStatus !== 'connected') {
      console.log(
        `[MyRose WhatsApp] ${unnotified.length} agendamento(s) na fila aguardando leitura do QR Code em http://localhost:${PORT}/qrcode`
      );
      return;
    }

    for (const appt of unnotified) {
      const msgText = buildBookingMessage(appt, studioSession);
      const clientJid = formatJid(appt.client_whatsapp);
      if (!clientJid) continue;

      try {
        const result = await sock.sendMessage(clientJid, { text: msgText });
        sentBookingIds.add(appt.id);
        saveSentIds();
        sentLogs.unshift({
          id: result?.key?.id || appt.id,
          number: String(appt.client_whatsapp),
          preview: msgText.slice(0, 90),
          sentAt: new Date().toISOString(),
          auto: true,
        });
        if (sentLogs.length > 50) sentLogs.pop();
        console.log(`[MyRose WhatsApp AUTO] Confirmação enviada para ${appt.client_name} (${appt.client_whatsapp})`);

        // Notifica também a dona do estúdio se o número for diferente do da cliente
        const ownerDigits = String(studioSession.studio?.whatsapp || '').replace(/\D/g, '');
        const clientDigits = String(appt.client_whatsapp || '').replace(/\D/g, '');
        if (ownerDigits.length >= 10 && ownerDigits !== clientDigits) {
          const ownerJid = formatJid(ownerDigits);
          const dateBR = String(appt.appointment_date || '').split('-').reverse().join('/');
          const procNames = Array.isArray(appt.items) && appt.items.length > 0
            ? appt.items.map((i) => i.subservice_name).join(', ')
            : 'Atendimento';
          await sock.sendMessage(ownerJid, {
            text: `🌹 *Novo agendamento no MyRose!*\nCliente: ${appt.client_name} (${appt.client_whatsapp})\nData: ${dateBR} às ${String(appt.start_time || '').slice(0, 5)}\nProcedimento: ${procNames}`,
          }).catch(() => {});
        }
      } catch (sendErr) {
        console.error(`[MyRose WhatsApp AUTO] Erro ao enviar para ${appt.client_whatsapp}:`, sendErr.message);
      }
    }

    pendingQueue = pendingQueue.filter((item) => !sentBookingIds.has(item.id));
  } catch (err) {
    lastPollError = err.message;
  } finally {
    pollInFlight = false;
  }
}

async function startWhatsApp() {
  connectionStatus = 'connecting';
  const authDir = path.join(__dirname, 'auth_info_baileys');
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    // usa versao padrao do Baileys se offline
  }

  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['MyRose Studio', 'Chrome', '2.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrImage = await qrcode.toDataURL(qr);
      connectionStatus = 'qr_ready';
      console.log('\n======================================================');
      console.log(' [MyRose WhatsApp] NOVO QR CODE GERADO!');
      console.log(` Abra no navegador: http://localhost:${PORT}/qrcode`);
      console.log(' Ou escaneie direto na aba Automações do MyRose.');
      console.log('======================================================\n');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.status;
      const isReplaced = statusCode === DisconnectReason.connectionReplaced;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const shouldReconnect = !isLoggedOut && !isReplaced;
      connectionStatus = isReplaced ? 'replaced' : isLoggedOut ? 'logged_out' : 'disconnected';
      userInfo = null;

      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      }
    } else if (connection === 'open') {
      connectionStatus = 'connected';
      qrImage = null;
      userInfo = sock.user;
      console.log('\n======================================================');
      console.log(' [MyRose WhatsApp] CONECTADO COM SUCESSO!');
      console.log(` Conta conectada: ${sock.user?.id}`);
      console.log('======================================================\n');
      void pollNewAppointments();
    }
  });

  // Assistente Rose IA integrada no WhatsApp (comandos rápidos)
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.message) continue;
      const remoteJid = msg.key.remoteJid;
      if (!remoteJid || !remoteJid.endsWith('@s.whatsapp.net')) continue;

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ''
      ).trim();

      if (!text.startsWith('!')) continue;
      const cmd = text.toLowerCase();

      if (cmd === '!ajuda' || cmd === '!rose') {
        await sock.sendMessage(remoteJid, {
          text:
            '🌹 *Assistente Rose IA — MyRose*\n\n' +
            'Comandos disponíveis:\n' +
            '• *!ajuda* — Exibe este menu\n' +
            '• *!painel* — Link direto do seu painel MyRose\n' +
            '• *!agendar* — Link público de agendamento 24h\n' +
            '• *!status* — Verifica status do servidor WhatsApp',
        });
      } else if (cmd === '!painel') {
        await sock.sendMessage(remoteJid, {
          text: '🌹 Acesse seu painel MyRose: https://myrose-app.pages.dev/dashboard',
        });
      } else if (cmd === '!agendar') {
        const slug = studioSession?.studio?.booking_slug || 'studio-demo';
        await sock.sendMessage(remoteJid, {
          text: `📅 Link público de agendamento: https://myrose-app.pages.dev/agendar/${slug}`,
        });
      } else if (cmd === '!status') {
        await sock.sendMessage(remoteJid, {
          text: `✅ Servidor MyRose WhatsApp ativo! Disparos na sessão: ${sentLogs.length} · Fila: ${pendingQueue.length}.`,
        });
      }
    }
  });
}

app.get('/status', (_req, res) => {
  res.json({
    status: connectionStatus,
    user: userInfo,
    hasQr: Boolean(qrImage),
    sentCount: sentLogs.length,
    recentLogs: sentLogs.slice(0, 15),
    sessionConfigured: Boolean(studioSession?.studio?.id),
    studioName: studioSession?.studio?.business_name || null,
    pendingQueueCount: pendingQueue.length,
    pendingQueue: pendingQueue.slice(0, 10),
    lastPollAt,
    lastPollError,
  });
});

app.get('/qr-data', (_req, res) => {
  res.json({
    status: connectionStatus,
    qrImage,
    user: userInfo,
    sentCount: sentLogs.length,
    recentLogs: sentLogs.slice(0, 15),
    sessionConfigured: Boolean(studioSession?.studio?.id),
    studioName: studioSession?.studio?.business_name || null,
    pendingQueueCount: pendingQueue.length,
    pendingQueue: pendingQueue.slice(0, 10),
    lastPollAt,
    lastPollError,
  });
});

app.post('/configure-session', async (req, res) => {
  const { supabaseUrl, anonKey, accessToken, refreshToken, studio, confirmTemplate } = req.body || {};
  if (!supabaseUrl || !anonKey || !accessToken || !studio?.id) {
    return res.status(400).json({ error: 'Dados de sessão do estúdio incompletos' });
  }
  studioSession = {
    supabaseUrl: String(supabaseUrl).replace(/\/+$/, ''),
    anonKey: String(anonKey),
    accessToken: String(accessToken),
    refreshToken: refreshToken ? String(refreshToken) : null,
    studio,
    confirmTemplate: confirmTemplate ? String(confirmTemplate) : null,
    updatedAt: new Date().toISOString(),
  };
  writeJsonSafe(SESSION_FILE, studioSession);
  await pollNewAppointments();
  return res.json({
    ok: true,
    studioName: studio.business_name,
    pendingQueueCount: pendingQueue.length,
  });
});

app.post('/poll-now', async (_req, res) => {
  await pollNewAppointments();
  return res.json({
    ok: true,
    status: connectionStatus,
    pendingQueueCount: pendingQueue.length,
    pendingQueue: pendingQueue.slice(0, 10),
    sentCount: sentLogs.length,
    lastPollError,
  });
});

app.get('/qrcode', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Conexão WhatsApp — MyRose</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #fafafa; color: #09090b; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 20px; padding: 32px; max-width: 460px; width: 100%; text-align: center; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); }
    h1 { font-size: 22px; color: #09090b; margin-bottom: 6px; }
    h1 span { color: #b91c1c; }
    p.sub { color: #71717a; font-size: 13px; margin-bottom: 20px; }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; font-size: 12px; font-weight: 600; margin-bottom: 16px; }
    .badge-ready { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
    .badge-connected { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
    .qr-frame { background: #fff; padding: 12px; border: 1px solid #e4e4e7; border-radius: 16px; display: inline-block; margin-bottom: 16px; }
    .qr-frame img { display: block; width: 250px; height: 250px; }
    .meta { margin-top: 12px; font-size: 12px; color: #52525b; background: #f4f4f5; padding: 10px; border-radius: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>My<span>Rose</span> WhatsApp</h1>
    <p class="sub">Servidor Local de Lembretes Automáticos & Assistente Rose IA</p>
    <div id="content">Carregando...</div>
  </div>
  <script>
    async function poll() {
      try {
        const r = await fetch('/qr-data');
        const d = await r.json();
        const el = document.getElementById('content');
        const meta = '<div class="meta">Estúdio sincronizado: <strong>' + (d.studioName || 'Abra a aba WhatsApp & Rose IA no MyRose') + '</strong><br/>Na fila: <strong>' + (d.pendingQueueCount || 0) + '</strong> · Enviados: <strong>' + (d.sentCount || 0) + '</strong></div>';
        if (d.status === 'connected') {
          el.innerHTML = '<div class="badge badge-connected">✅ WhatsApp Conectado</div><p style="font-size:13px;color:#3f3f46">Pronto para enviar confirmações automáticas assim que suas clientes agendarem.</p>' + meta;
        } else if (d.status === 'qr_ready' && d.qrImage) {
          el.innerHTML = '<div class="badge badge-ready">Escaneie o QR Code no WhatsApp</div><div class="qr-frame"><img src="' + d.qrImage + '" /></div><p style="font-size:12px;color:#71717a">WhatsApp → Aparelhos Conectados → Conectar Aparelho</p>' + meta;
        } else {
          el.innerHTML = '<div class="badge badge-ready">Inicializando sessão...</div>' + meta;
        }
      } catch (e) {}
    }
    setInterval(poll, 2500);
    poll();
  </script>
</body>
</html>`);
});

app.post('/message/sendText/:instance', async (req, res) => {
  try {
    const { number, text } = req.body || {};
    if (!number || !text) {
      return res.status(400).json({ error: 'Parâmetros "number" e "text" são obrigatórios' });
    }
    if (!sock || connectionStatus !== 'connected') {
      return res.status(503).json({ error: 'WhatsApp desconectado. Escaneie o QR Code.' });
    }

    const jid = formatJid(number);
    const result = await sock.sendMessage(jid, { text });
    sentLogs.unshift({
      id: result?.key?.id || String(Date.now()),
      number: String(number),
      preview: String(text).slice(0, 80),
      sentAt: new Date().toISOString(),
    });
    if (sentLogs.length > 50) sentLogs.pop();

    return res.json({
      status: 'success',
      key: result?.key,
      message: 'Mensagem enviada com sucesso',
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Erro ao enviar mensagem' });
  }
});

app.post('/logout', async (_req, res) => {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
    }
    const authDir = path.join(__dirname, 'auth_info_baileys');
    if (fs.existsSync(authDir)) {
      fs.rmSync(authDir, { recursive: true, force: true });
    }
    qrImage = null;
    userInfo = null;
    connectionStatus = 'disconnected';
    setTimeout(startWhatsApp, 1000);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`[MyRose WhatsApp] Rodando em http://localhost:${PORT}`);
  console.log(`[MyRose WhatsApp] QR Code: http://localhost:${PORT}/qrcode`);
  startWhatsApp();
  setInterval(() => void pollNewAppointments(), 10000);
});
