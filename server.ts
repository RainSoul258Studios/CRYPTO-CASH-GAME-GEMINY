import express from 'express';
import { createServer as createViteServer } from 'vite';
import mongoose from 'mongoose';
import { Sequelize, DataTypes } from 'sequelize';
import cors from 'cors';
import path from 'path';

// --- Filter for standardized logging ---
function logFilter(action: string, data: any): string {
  const timestamp = new Date().toISOString();
  const dataString = typeof data === 'object' ? JSON.stringify(data) : String(data);
  return `[${timestamp}] ACTION: ${action.toUpperCase()} | DATA: ${dataString}`;
}

// --- SQL Database Setup (Accounting & Auditing) ---
const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: './database.sqlite',
  logging: false
});

const TransactionLog = sequelize.define('TransactionLog', {
  address: { type: DataTypes.STRING, allowNull: false },
  type: { type: DataTypes.STRING, allowNull: false }, // 'DEPOSIT', 'WITHDRAW', 'GAME_EVENT'
  amount: { type: DataTypes.FLOAT, allowNull: true },
  txHash: { type: DataTypes.STRING, allowNull: true },
  network: { type: DataTypes.STRING, allowNull: true },
  details: { type: DataTypes.TEXT, allowNull: true },
  standardizedLog: { type: DataTypes.TEXT, allowNull: false }
});

// --- MongoDB Setup (Game State & Logic) ---
const GameStateSchema = new mongoose.Schema({
  address: { type: String, required: true, unique: true },
  usdtBalance: { type: Number, default: 0 },
  gameState: { type: Object, default: {} },
  lastUpdated: { type: Date, default: Date.now }
});
const GameState = mongoose.model('GameState', GameStateSchema);

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json());

  // Connect to Databases
  try {
    await sequelize.sync();
    console.log('SQL Database synced for accounting and auditing.');
    
    // For MongoDB, we use a local memory server or expect a connection string.
    // In this environment, we'll attempt to connect, but if it fails (no local mongo),
    // we'll log it. In a real production environment, MONGODB_URI would be set.
    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/cryptocave';
    mongoose.connect(mongoUri).then(() => {
      console.log('MongoDB connected for game state and logic.');
    }).catch(err => {
      console.warn('MongoDB connection failed (expected if no local instance is running). Game state will not persist to Mongo.', err.message);
    });
  } catch (error) {
    console.error('Database setup error:', error);
  }

  // --- API Routes ---

  app.get('/api/config', (req, res) => {
    res.json({ gameWallet: process.env.GAME_WALLET_ADDRESS || '0x0000000000000000000000000000000000000000' });
  });

  app.get('/api/balance/:address', async (req, res) => {
    try {
      const { address } = req.params;
      let state;
      if (mongoose.connection.readyState === 1) {
        state = await GameState.findOne({ address });
        if (!state) {
          state = await GameState.create({ address, usdtBalance: 0 });
        }
      } else {
        // Fallback if Mongo is not running
        state = { usdtBalance: 0, gameState: {} };
      }
      res.json({ success: true, balance: state.usdtBalance, gameState: state.gameState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/deposit', async (req, res) => {
    try {
      const { address, amount, txHash, network, chainId } = req.body;
      
      let balance = amount;
      if (mongoose.connection.readyState === 1) {
        // Update MongoDB
        const state = await GameState.findOneAndUpdate(
          { address },
          { $inc: { usdtBalance: amount } },
          { new: true, upsert: true }
        );
        balance = state.usdtBalance;
      }

      // Log to SQL with standardized filter
      const logStr = logFilter('deposit', req.body);
      await TransactionLog.create({
        address, type: 'DEPOSIT', amount, txHash, network, details: JSON.stringify({ chainId }), standardizedLog: logStr
      });

      res.json({ success: true, balance });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/withdraw', async (req, res) => {
    try {
      const { address, targetAddress, amount, network } = req.body;
      const fee = amount * 0.02;
      const totalDeduction = amount + fee;
      const finalTarget = targetAddress || address;

      let balance = 0;
      if (mongoose.connection.readyState === 1) {
        const state = await GameState.findOne({ address });
        if (!state || state.usdtBalance < totalDeduction) {
          return res.status(400).json({ success: false, error: 'Insufficient funds' });
        }
        state.usdtBalance -= totalDeduction;
        await state.save();
        balance = state.usdtBalance;
      }

      // Mock txHash for withdrawal
      const txHash = '0x' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

      // Log to SQL with standardized filter
      const logStr = logFilter('withdraw', req.body);
      await TransactionLog.create({
        address, type: 'WITHDRAW', amount, txHash, network, details: JSON.stringify({ fee, targetAddress: finalTarget }), standardizedLog: logStr
      });

      res.json({ success: true, txHash, balance, targetAddress: finalTarget });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/save-game', async (req, res) => {
    try {
      const { address, gameState } = req.body;
      
      // Basic validation to prevent obvious cheating
      if (gameState.hp > 9999 || gameState.attack > 9999) {
         return res.status(400).json({ success: false, error: 'Invalid game state parameters detected.' });
      }

      if (mongoose.connection.readyState === 1) {
        await GameState.findOneAndUpdate(
          { address },
          { gameState, lastUpdated: new Date() },
          { upsert: true }
        );
      }

      // Log to SQL with standardized filter
      const logStr = logFilter('save_game', { address, floor: gameState.floor, hp: gameState.hp });
      await TransactionLog.create({
        address, type: 'GAME_EVENT', standardizedLog: logStr
      });

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/leaderboard', async (req, res) => {
    try {
      if (mongoose.connection.readyState === 1) {
        const topPlayers = await GameState.find({}, 'address usdtBalance gameState.floor')
          .sort({ usdtBalance: -1 })
          .limit(10);
        res.json({ success: true, leaderboard: topPlayers });
      } else {
        res.json({ success: true, leaderboard: [] });
      }
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
