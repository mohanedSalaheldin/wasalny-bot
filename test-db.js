const prisma = require('./db');

async function testDB() {
    console.log('🧪 Testing Database Operations...');
    
    try {
        // Create a test order
        const order = await prisma.order.create({
            data: {
                customerPhone: 'test_phone_123',
                productName: 'Test Burger',
                price: 99.99,
                status: 'PENDING'
            }
        });
        console.log('✅ Order Created:', order.id);

        // Update it
        const updated = await prisma.order.update({
            where: { id: order.id },
            data: {
                location: 'https://maps.google.com/?q=123,456',
                status: 'READY_FOR_CONFIRMATION'
            }
        });
        console.log('✅ Order Updated:', updated.status);

        // Cleanup
        await prisma.order.delete({ where: { id: order.id } });
        console.log('✅ Cleanup Complete.');
        
    } catch (error) {
        console.error('❌ Test Failed:', error);
    } finally {
        await prisma.$disconnect();
    }
}

testDB();
