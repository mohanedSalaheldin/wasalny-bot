const { PrismaClient } = require('@prisma/client');
const path = require('path');
const fs = require('fs');

let dbPath = path.join(__dirname, 'prisma', 'dev.db');

if (process.versions && process.versions.electron) {
    const { app } = require('electron');
    const userDataPath = app.getPath('userData');
    dbPath = path.join(userDataPath, 'dev.db');
    
    // Copy the original empty DB to userData if it does not exist (needed for production)
    if (!fs.existsSync(dbPath)) {
        const templatePath = path.join(__dirname, 'prisma', 'dev.db');
        if (fs.existsSync(templatePath)) {
            fs.copyFileSync(templatePath, dbPath);
        }
    }
}

const prisma = new PrismaClient({
    datasources: {
        db: {
            url: `file:${dbPath}`
        }
    }
});

module.exports = prisma;