const { app, BrowserWindow } = require('electron');
const path = require('path');
const net = require('net');

// Find a free port before requiring server.js
function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

function createWindow(port) {
    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        autoHideMenuBar: true,
        // icon: path.join(__dirname, 'assets/icon.ico'), // You can add an icon here later
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    // Load Dashboard
    setTimeout(() => {
        win.loadURL(`http://localhost:${port}`);
    }, 1500);

    // Close the backend process gracefully when window closes
    win.on('closed', () => {
        process.exit(0);
    });
}

app.whenReady().then(async () => {
    const port = await getFreePort();
    process.env.PORT = port;
    
    // Start Express + Bot
    require('./server.js');
    
    createWindow(port);
});

app.on('window-all-closed', () => {
    app.quit();
});
app.on('will-quit', () => {
    process.exit(0);
});
