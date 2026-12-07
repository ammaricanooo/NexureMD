import { Sequelize } from 'sequelize';
import config from '../config.js';

let sequelize;

if (config.DB_DRIVER === 'sqlite3') {
    sequelize = new Sequelize({
        dialect: 'sqlite',
        storage: './databases/nexure_wa.sqlite',
        logging: false
    });
} else {
    // Default to mariadb/mysql with production pool & auto-reconnect tuning
    sequelize = new Sequelize(config.DB_NAME, config.DB_USER, config.DB_PASS, {
        host: config.DB_HOST,
        port: config.DB_PORT,
        dialect: config.DB_DRIVER === 'mariadb' ? 'mariadb' : 'mysql',
        logging: false,
        pool: {
            max: 10,
            min: 2,
            acquire: 30000,
            idle: 10000,
            evict: 5000
        },
        dialectOptions: {
            connectTimeout: 20000
        },
        retry: {
            max: 3,
            match: [
                /ETIMEDOUT/,
                /EHOSTUNREACH/,
                /ECONNRESET/,
                /ECONNREFUSED/,
                /ESOCKETTIMEDOUT/,
                /EPIPE/,
                /PROTOCOL_CONNECTION_LOST/,
                /SequelizeConnectionError/,
                /SequelizeConnectionRefusedError/,
                /SequelizeHostNotReachableError/,
                /SequelizeConnectionTimedOutError/
            ]
        }
    });
}

export default sequelize;
