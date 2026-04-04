const express = require('express');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const prisma = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// Bot State
let botState = {
    qr: null,
    connected: false,
    lastError: null,
    isStarting: false
};

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));

// Web Routes
app.get('/', async (req, res) => {
    try {
        const orders = await prisma.order.findMany({
            orderBy: { createdAt: 'desc' }
        });
        // We'll also fetch users to show names in dashboard
        const users = await prisma.user.findMany();
        const userMap = users.reduce((acc, user) => {
            acc[user.phone] = user.name || "عميل جديد";
            return acc;
        }, {});

        res.render('dashboard', { orders, botState, userMap });
    } catch (error) {
        console.error(error);
        res.status(500).send('Error loading dashboard');
    }
});

app.post('/orders/:id/status', express.json(), async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    try {
        await prisma.order.update({
            where: { id: parseInt(id) },
            data: { status }
        });
        res.json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/restart-bot', (req, res) => {
    const authDir = path.join(__dirname, 'auth_info_baileys');
    try {
        if (fs.existsSync(authDir)) {
            // Give it a moment to release file handles if any
            fs.rmSync(authDir, { recursive: true, force: true });
        }
        res.send('جاري إعادة تشغيل البوت... تم مسح بيانات الجلسة. يرجى تحديث الصفحة بعد ثوانٍ قليلة.');
        process.exit(1);
    } catch (error) {
        console.error('Restart Error:', error);
        res.status(500).send(`فشل مسح بيانات الجلسة: ${error.message}. تأكد من إغلاق أي نوافذ Terminal أخرى تشغل البوت حالياً.`);
    }
});

// Bot Logic
async function startBot() {
    if (botState.isStarting) return;
    botState.isStarting = true;

    try {
        const logger = pino({ level: 'info' });
        const { version, isLatest } = await fetchLatestBaileysVersion();
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
        console.log(`📡 Using Baileys v${version.join('.')} (Latest: ${isLatest})`);

        const sock = makeWASocket({
            logger,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            version,
            // printQRInTerminal is deprecated in Baileys 7.x - we handle QR manually below
            browser: ["Linux", "Chrome", "121.0.6167.140"],
            markOnline: true,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false
        });

        // TIP: To use Pairing Code instead of QR, uncomment the lines below and use your number:
        /*
        if (!sock.authState.creds.registered) {
            const phoneNumber = "201507477210"; 
            setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(phoneNumber);
                    console.log(`🎯 PAIRING CODE: ${code}`);
                } catch (err) {
                    console.error('Failed to request pairing code:', err);
                }
            }, 6000);
        }
        */

        console.log('🤖 Connecting to WhatsApp...');
        sock.ev.on('creds.update', saveCreds);

        // Registry for LID to Phone mapping
        const lidToPhoneMap = new Map();

        sock.ev.on('contacts.upsert', contacts => {
            contacts.forEach(c => {
                if (c.id && c.id.endsWith('@lid') && c.id.split('@')[0].includes(':')) {
                    // This is an LID with a linked phone
                    const cleanLid = c.id.split(':')[0];
                    const phone = cleanLid; // Fallback
                    // Sometimes PN is in the contact object
                }
            });
        });

        sock.ev.on('contacts.update', updates => {
            for (const update of updates) {
                // Determine potential LID and Phone Number
                const id = update.id;
                const pn = update.pn || update.phoneNumber;

                if (id && id.endsWith('@lid')) {
                    const cleanLid = id.split('@')[0].split(':')[0];
                    if (pn) {
                        const cleanPhone = pn.split('@')[0];
                        lidToPhoneMap.set(cleanLid, cleanPhone);
                        console.log(`🔗 Mapped LID: ${cleanLid} -> Phone: ${cleanPhone}`);
                    }
                }
            }
        });

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (qr) {
                botState.qr = qr;
                botState.connected = false;
                console.log('⚠️ QR Code received! Generate in terminal and update dashboard.');
                qrcode.generate(qr, { small: true });
            }
            if (connection === 'close') {
                botState.connected = false;
                const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
                console.log('🔄 Connection closed. Reason:', reason);

                if (reason === DisconnectReason.loggedOut || reason === 401) {
                    console.log('❌ Logged out. Clearing session and restarting for new QR...');
                    const authDir = path.join(__dirname, 'auth_info_baileys');
                    if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
                    botState.qr = null;
                    botState.isStarting = false;
                    startBot();
                } else {
                    // 515 = normal restart required after pairing — just reconnect with existing session
                    console.log('🔁 Reconnecting with existing session (reason:', reason, ')...');
                    botState.isStarting = false;
                    startBot();
                }
            } else if (connection === 'open') {
                botState.connected = true;
                botState.qr = null;
                botState.isStarting = false;
                console.log('✅ Bot connected successfully.');
            }
        });

        sock.ev.on('messages.upsert', async m => {
            const msg = m.messages[0];
            if (!msg.message || msg.key.fromMe) return;

            const from = msg.key.remoteJid;
            if (from.endsWith('@g.us')) return; // Ignore groups

            // ── Extract text from any message type ──
            const text = (
                msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.listResponseMessage?.title ||
                msg.message.buttonsResponseMessage?.selectedButtonId || ""
            ).trim();

            // ── Message type detector ──
            const msgType = Object.keys(msg.message)[0];
            const isAudio = !!msg.message.audioMessage;
            const isOrder = !!(msg.message.orderMessage || msg.message.extendedTextMessage?.contextInfo?.quotedMessage?.orderMessage);

            // ── Helper: send catalog link ──
            const sendCatalog = async (name) => {
                const catalogNum = sock.user.id.split(':')[0];
                await sock.sendMessage(from, {
                    text: `أهلاً بك يا ${name}! 🍔 تفضل بتصفح كتالوجنا واختر ما يعجبك:\nhttps://wa.me/c/${catalogNum}`
                });
            };

            try {
                const cleanJid = from.split('@')[0].split(':')[0];

                // ── Get or create user ──
                let user = await prisma.user.findUnique({ where: { phone: from } });

                // ── Active/Passive LID Resolution Logic ──
                if (from.endsWith('@lid')) {
                    // Note: Active onWhatsApp query is disabled as LIDs are no longer supported there
                    // We rely on the lidToPhoneMap populated via contacts.update
                    if (!lidToPhoneMap.has(cleanJid)) {
                        // Check if the message itself contains the mapping (rare but possible in context)
                        const contextInfo = msg.message?.extendedTextMessage?.contextInfo ||
                            msg.message?.imageMessage?.contextInfo || {};
                        if (contextInfo.externalAdReply?.sourceId) {
                            // Some ads/catalogs reveal IDs - we can log this for future research
                        }
                    }
                }

                if (!user) {
                    user = await prisma.user.create({
                        data: { phone: from, role: 'CUSTOMER', state: 'WAITING_FOR_NAME' }
                    });
                    await sock.sendMessage(from, {
                        text: 'مرحباً بك في توصيل! 👋\nلخدمتك بشكل أفضل يرجى إرسال اسمك الكريم أولاً.'
                    });
                    return;
                }

                // ══════════════════════════════════════
                // 1. Handle incoming ORDER (from catalog)
                //    Works regardless of user state
                // ══════════════════════════════════════
                if (isOrder) {
                    const orderData = msg.message.orderMessage ||
                        msg.message.extendedTextMessage.contextInfo.quotedMessage.orderMessage;

                    console.log('📦 Raw Order — orderId:', orderData.orderId, '| itemCount:', orderData.itemCount);

                    // ── Fetch real product names via getOrderDetails ──
                    // orderTitle = catalog/business name (NOT product name)
                    // Product names only come from the getOrderDetails API call
                    let productName = `${orderData.itemCount || 1} منتج من الكتالوج`;
                    try {
                        const details = await sock.getOrderDetails(orderData.orderId, orderData.token);
                        console.log('📦 Order Details:', JSON.stringify(details, null, 2));
                        if (details && details.products && details.products.length > 0) {
                            productName = details.products.map(p => {
                                const qty = (p.quantity && p.quantity > 1) ? `${p.quantity}x ` : '';
                                return `${qty}${p.name || p.title || 'منتج'}`;
                            }).join('\n- ');
                        }
                    } catch (orderErr) {
                        console.error('⚠️ getOrderDetails failed, using item count fallback:', orderErr.message);
                    }

                    const price = parseFloat(orderData.totalAmount1000) / 1000 || 0;
                    console.log(`📦 Final product name: "${productName}" | Price: ${price}`);

                    const newOrder = await prisma.order.create({
                        data: { customerPhone: from, productName, price, status: 'PENDING' }
                    });

                    if (!user.name) {
                        // No name yet → ask for name first, keep order pending
                        await sock.sendMessage(from, {
                            text: `وصلنا طلبك الجميل! 🍔\nلكن قبل التأكيد، نرجو إرسال اسمك الكريم أولاً.`
                        });
                        await prisma.user.update({ where: { phone: from }, data: { state: 'WAITING_FOR_NAME' } });
                    } else {
                        // Has name → ask for voice description
                        await sock.sendMessage(from, {
                            text: `تم استلام طلبك! ✅\n*${productName}*\n\nفضلاً سجّل رسالة صوتية توضح وصف البيت بالتفصيل (الحي، الشارع، علامة مميزة) لنصلك بسرعة 🎙️`
                        });
                        await prisma.user.update({ where: { phone: from }, data: { state: 'WAITING_FOR_VOICE' } });
                    }
                    return;
                }

                // ══════════════════════════════════════
                // 2. State: WAITING_FOR_NAME
                // ══════════════════════════════════════
                if (user.state === 'WAITING_FOR_NAME') {
                    if (text && text.length > 2) {
                        // Save name
                        user = await prisma.user.update({
                            where: { phone: from },
                            data: { name: text, state: 'IDLE' }
                        });
                        await sock.sendMessage(from, {
                            text: `تشرّفنا يا ${text}! 🎉`
                        });

                        // Check if there's a pending order waiting for voice
                        const pendingOrder = await prisma.order.findFirst({
                            where: { customerPhone: from, status: 'PENDING' },
                            orderBy: { createdAt: 'desc' }
                        });

                        if (pendingOrder) {
                            await sock.sendMessage(from, {
                                text: `طلبك *${pendingOrder.productName}* محفوظ ✅\nالآن سجّل رسالة صوتية توضح وصف موقعك (الحي، الشارع، علامة مميزة) لنصلك بسرعة 🎙️`
                            });
                            await prisma.user.update({ where: { phone: from }, data: { state: 'WAITING_FOR_VOICE' } });
                        } else {
                            await sendCatalog(text);
                        }
                    } else if (text) {
                        await sock.sendMessage(from, {
                            text: 'يرجى إرسال اسمك بشكل صحيح (أكثر من حرفين). 😊'
                        });
                    }
                    // Ignore non-text (images, stickers, etc.) while waiting for name
                    return;
                }

                // ══════════════════════════════════════
                // 3. State: WAITING_FOR_VOICE
                // ══════════════════════════════════════
                if (user.state === 'WAITING_FOR_VOICE') {
                    const pendingOrder = await prisma.order.findFirst({
                        where: { customerPhone: from, status: 'PENDING' },
                        orderBy: { createdAt: 'desc' }
                    });

                    if (!pendingOrder) {
                        // No pending order found — reset state
                        await prisma.user.update({ where: { phone: from }, data: { state: 'IDLE' } });
                        await sendCatalog(user.name || 'صديقنا');
                        return;
                    }

                    if (isAudio) {
                        // ✅ Got the voice note!
                        const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
                            logger,
                            reuploadRequest: sock.updateMediaMessage
                        });
                        const fileName = `order_${pendingOrder.id}_voice.ogg`;
                        const folderPath = path.join(__dirname, 'public', 'recordings');
                        if (!fs.existsSync(folderPath)) fs.mkdirSync(folderPath, { recursive: true });
                        fs.writeFileSync(path.join(folderPath, fileName), buffer);

                        await prisma.order.update({
                            where: { id: pendingOrder.id },
                            data: { voiceNote: `/recordings/${fileName}` }
                        });
                        await prisma.user.update({ where: { phone: from }, data: { state: 'WAITING_FOR_RECEIPT' } });
                        await sock.sendMessage(from, {
                            text: 'شكراً لك! ✅ تم استلام وصف موقعك صوتياً.\n\nلتأكيد طلبك النهائي، يرجى تحويل إجمالي المبلغ وإرسال **صورة إشعار الدفع** (سكرين شوت) من تطبيق بنكك 💳'
                        });

                    } else {
                        // ❌ Wrong message type — smart response
                        let hint = 'يرجى الضغط على زر المايك 🎤 وتسجيل وصف موقعك صوتياً.';
                        if (msgType === 'imageMessage') {
                            hint = 'استلمنا صورتك، لكن نحتاج وصف *صوتي* لموقعك 🎤 اضغط على المايك وحدد الحي والشارع.';
                        } else if (msgType === 'videoMessage') {
                            hint = 'شكراً على الفيديو 😊 لكن نحتاج *رسالة صوتية* قصيرة تصف موقعك فقط.';
                        } else if (msgType === 'stickerMessage') {
                            hint = 'الستيكر وصل! 😄 لكن نحتاج وصف *صوتي* للموقع — اضغط المايك وحدد الحي والشارع.';
                        } else if (text) {
                            hint = `وصلنا ردك، لكن نحتاج **رسالة صوتية** لتوصيلك بدقة 🎙️\nاضغط على المايك وقل: الحي، الشارع، وأي علامة مميزة قريبة منك.`;
                        }
                        await sock.sendMessage(from, { text: `عذراً يا غالي 🙏\n${hint}` });
                    }
                    return;
                }

                // ══════════════════════════════════════
                // 3.5. State: WAITING_FOR_RECEIPT
                // ══════════════════════════════════════
                if (user.state === 'WAITING_FOR_RECEIPT') {
                    const pendingOrder = await prisma.order.findFirst({
                        where: { customerPhone: from, status: 'PENDING' },
                        orderBy: { createdAt: 'desc' }
                    });

                    if (!pendingOrder) {
                        await prisma.user.update({ where: { phone: from }, data: { state: 'IDLE' } });
                        await sendCatalog(user.name || 'صديقنا');
                        return;
                    }

                    if (msgType === 'imageMessage') {
                        // ✅ Got the receipt!
                        try {
                            const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
                                logger,
                                reuploadRequest: sock.updateMediaMessage
                            });
                            const fileName = `order_${pendingOrder.id}_receipt.jpg`;
                            const folderPath = path.join(__dirname, 'public', 'receipts');
                            if (!fs.existsSync(folderPath)) fs.mkdirSync(folderPath, { recursive: true });
                            fs.writeFileSync(path.join(folderPath, fileName), buffer);

                            await prisma.order.update({
                                where: { id: pendingOrder.id },
                                data: { receiptImage: `/receipts/${fileName}`, status: 'READY_FOR_CONFIRMATION' }
                            });
                            await prisma.user.update({ where: { phone: from }, data: { state: 'IDLE' } });
                            await sock.sendMessage(from, {
                                text: 'تم استلام الإشعار بنجاح! ✅\nتم تأكيد طلبك وسيتواصل معك المندوب قريباً. 🚗'
                            });

                            // ── Admin Notification ──
                            try {
                                const groups = await sock.groupFetchAllParticipating();
                                const adminGroup = Object.values(groups).find(g => g.subject === 'Admin (just for testing)');

                                if (!adminGroup) {
                                    console.warn('⚠️ Admin group not found!');
                                } else {
                                    let cleanJid = from.split('@')[0].split(':')[0];
                                    let displayPhone = cleanJid;
                                    let contactLink = `https://wa.me/${displayPhone}`;
                                    
                                    if (from.endsWith('@lid')) {
                                        if (lidToPhoneMap.has(cleanJid)) {
                                            displayPhone = lidToPhoneMap.get(cleanJid);
                                            contactLink = `https://wa.me/${displayPhone}`;
                                        } else {
                                            displayPhone = from; 
                                            contactLink = `(اضغط على المعرف أعلاه للمراسلة فوراً)`;
                                        }
                                    }

                                    const now = new Date().toLocaleString('ar-EG');
                                    const receiptText =
                                        `----------------------------\n` +
                                        `   🍔 *TAWSEEL RECEIPT* 🍔\n` +
                                        `----------------------------\n` +
                                        `📅 *التوقيت:* ${now}\n` +
                                        `📦 *رقم الطلب:* #${pendingOrder.id}\n` +
                                        `----------------------------\n` +
                                        `👤 *العميل:* ${user.name} (@${from.split('@')[0]})\n` +
                                        `📞 *الهاتف:* ${displayPhone}\n` +
                                        `🔗 *رابط التواصل:* ${contactLink}\n` +
                                        `----------------------------\n` +
                                        `📝 *الطلب:*\n- ${pendingOrder.productName}\n` +
                                        `----------------------------\n` +
                                        `💰 *المجموع:* ${pendingOrder.price} جنيه\n` +
                                        `----------------------------\n` +
                                        `📸 *تم استلام إشعار الدفع والوصف الصوتي (مرفقين أدناه)*`;

                                    console.log('📨 Sending text receipt to admin group...');
                                    await sock.sendMessage(adminGroup.id, { 
                                        text: receiptText,
                                        mentions: [from] 
                                    });

                                    // Send voice note
                                    if (pendingOrder.voiceNote) {
                                        console.log('🎙️ Sending voice note to admin...');
                                        const voicePath = path.join(__dirname, 'public', pendingOrder.voiceNote.replace('/recordings/', 'recordings/'));
                                        if (fs.existsSync(voicePath)) {
                                            await sock.sendMessage(adminGroup.id, {
                                                audio: fs.readFileSync(voicePath),
                                                mimetype: 'audio/ogg; codecs=opus',
                                                ptt: true
                                            });
                                        }
                                    }

                                    // Send receipt image
                                    console.log('📸 Sending receipt image to admin...');
                                    await sock.sendMessage(adminGroup.id, {
                                        image: buffer,
                                        caption: `صورة إشعار الدفع للطلب #${pendingOrder.id}`
                                    });
                                }
                            } catch (err) {
                                console.error('Admin notification failed:', err);
                            }
                        } catch (imgErr) {
                            console.error('Error downloading image:', imgErr);
                            await sock.sendMessage(from, { text: 'حدث خطأ في استلام الصورة، يرجى المحاولة مرة أخرى.' });
                        }
                    } else {
                        await sock.sendMessage(from, { text: 'عذراً يا غالي 🙏\nيرجى إرسال **صورة إشعار الدفع** من تطبيق بنكك لتأكيد طلبك 💳' });
                    }
                    return;
                }

                // ══════════════════════════════════════
                // 4. State: IDLE — Greeting / Fallback
                // ══════════════════════════════════════
                const greetings = ['سلام', 'مرحبا', 'مرحباً', 'هلا', 'اهلا', 'أهلاً', 'قائمة', '.menu', 'menu', 'hi', 'hello'];
                if (greetings.some(g => text.toLowerCase().includes(g))) {
                    await sendCatalog(user.name || 'صديقنا');
                } else {
                    // Unknown message — send helpful nudge
                    const catalogNum = sock.user.id.split(':')[0];
                    await sock.sendMessage(from, {
                        text: `عذراً، لم أفهم طلبك. 😊\nيمكنك تصفح كتالوجنا مباشرة وإضافة طلبك:\nhttps://wa.me/c/${catalogNum}\n\nأو اكتب *سلام* لعرض الخيارات.`
                    });
                }

            } catch (err) {
                console.error('Error processing message:', err);
            }
        });
    } catch (err) {
        console.error('❌ CRITICAL ERROR in startBot:', err);
        botState.isStarting = false;
        botState.lastError = err.message;
        setTimeout(startBot, 15000); // 15s delay to avoid throttling
    }
}

app.listen(PORT, () => {
    console.log(`🚀 Server and Bot running at http://localhost:${PORT}`);
    startBot().catch(err => console.log("Bot Error:", err));
});
