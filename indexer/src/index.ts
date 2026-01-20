/**
 * BlipScan Indexer
 * Reads Solana escrow program transactions and indexes them to PostgreSQL
 */

import { Connection, PublicKey } from '@solana/web3.js';
import { BorshAccountsCoder } from '@coral-xyz/anchor';
import { Pool } from 'pg';
import * as dotenv from 'dotenv';
import * as fs from 'fs';

dotenv.config();

// Load IDLs
const v1IdlPath = './blip_escrow_idl.json';
const v2IdlPath = './blip_protocol_v2_idl.json';
const V1_IDL = JSON.parse(fs.readFileSync(v1IdlPath, 'utf-8'));
const V2_IDL = JSON.parse(fs.readFileSync(v2IdlPath, 'utf-8'));

// ============================================
// CONFIGURATION
// ============================================

const V1_PROGRAM_ID = new PublicKey('HZ9ZSXtebTKYGRR7ZNsetroAT7Kh8ymKExcf5FF9dLNq');
const V2_PROGRAM_ID = new PublicKey('6AG4ccUtM1YPcVmkMrMTuhjEtY8E7p5qwT4nud6mea87');
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
const POLL_INTERVAL = 60000; // 60 seconds (1 minute) - reduced to avoid rate limits

// PostgreSQL connection - prefer DATABASE_URL if available
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'blipscan',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
    });

// ============================================
// TYPES
// ============================================

interface EscrowAccount {
  version: number;
  dealId: Buffer;
  maker: PublicKey;
  taker: PublicKey;
  arbiter: PublicKey;
  treasury: PublicKey;
  mint: PublicKey;
  amount: bigint;
  feeBps: number;
  status: { funded?: {}; locked?: {}; released?: {}; refunded?: {} };
  escrowBump: number;
  signerBump: number;
}

interface Trade {
  escrowAddress: string;
  dealId: string;
  signature: string;
  merchantPubkey: string;
  buyerPubkey: string | null;
  arbiterPubkey: string;
  treasuryPubkey: string;
  mintAddress: string;
  amount: string;
  feeBps: number;
  status: 'funded' | 'locked' | 'released' | 'refunded';
  createdSlot: number;
  createdAt: Date;
  lockedSlot: number | null;
  lockedAt: Date | null;
  releasedSlot: number | null;
  releasedAt: Date | null;
}

// ============================================
// INDEXER CLASS
// ============================================

class BlipScanIndexer {
  private connection: Connection;
  private v1LastProcessedSignature: string | null = null;
  private v1LastProcessedSlot: number = 0;
  private v2LastProcessedSignature: string | null = null;
  private v2LastProcessedSlot: number = 0;
  private v1Coder: BorshAccountsCoder;
  private v2Coder: BorshAccountsCoder | null = null;

  constructor() {
    this.connection = new Connection(RPC_URL, 'confirmed');
    this.v1Coder = new BorshAccountsCoder(V1_IDL);

    // Try to create V2 coder, but don't fail if it doesn't work
    try {
      this.v2Coder = new BorshAccountsCoder(V2_IDL);
    } catch (error) {
      console.warn('⚠️ Could not initialize V2 coder, will use manual parsing:', error);
      this.v2Coder = null;
    }
  }

  async start() {
    console.log('🚀 BlipScan Indexer Starting...');
    console.log(`📡 RPC: ${RPC_URL}`);
    console.log(`🔗 V1 Program: ${V1_PROGRAM_ID.toString()}`);
    console.log(`🔗 V2 Program: ${V2_PROGRAM_ID.toString()}`);

    // Load last cursors
    await this.loadCursors();

    // Start polling both programs
    this.poll();
  }

  private async loadCursors() {
    // Load V1 cursor (using camelCase column names for Prisma compatibility)
    const v1Result = await pool.query(
      'SELECT "lastProcessedSignature", "lastProcessedSlot" FROM indexer_cursor WHERE "programId" = $1',
      [V1_PROGRAM_ID.toString()]
    );

    if (v1Result.rows.length > 0) {
      this.v1LastProcessedSignature = v1Result.rows[0].lastProcessedSignature;
      this.v1LastProcessedSlot = v1Result.rows[0].lastProcessedSlot || 0;
      console.log(`📍 V1 resuming from slot ${this.v1LastProcessedSlot}`);
    } else {
      // Initialize cursor for V1 if not exists
      await pool.query(
        'INSERT INTO indexer_cursor ("programId", "lastProcessedSlot") VALUES ($1, 0) ON CONFLICT DO NOTHING',
        [V1_PROGRAM_ID.toString()]
      );
    }

    // Load V2 cursor
    const v2Result = await pool.query(
      'SELECT "lastProcessedSignature", "lastProcessedSlot" FROM indexer_cursor WHERE "programId" = $1',
      [V2_PROGRAM_ID.toString()]
    );

    if (v2Result.rows.length > 0) {
      this.v2LastProcessedSignature = v2Result.rows[0].lastProcessedSignature;
      this.v2LastProcessedSlot = v2Result.rows[0].lastProcessedSlot || 0;
      console.log(`📍 V2 resuming from slot ${this.v2LastProcessedSlot}`);
    } else {
      // Initialize cursor for V2 if not exists
      await pool.query(
        'INSERT INTO indexer_cursor ("programId", "lastProcessedSlot") VALUES ($1, 0) ON CONFLICT DO NOTHING',
        [V2_PROGRAM_ID.toString()]
      );
    }
  }

  private async poll() {
    try {
      await Promise.all([
        this.fetchAndIndexTransactions(V1_PROGRAM_ID, 'v1'),
        this.fetchAndIndexTransactions(V2_PROGRAM_ID, 'v2.2'),
      ]);
    } catch (error) {
      console.error('❌ Error polling:', error);
    }

    setTimeout(() => this.poll(), POLL_INTERVAL);
  }

  private async fetchAndIndexTransactions(programId: PublicKey, version: string) {
    const isV1 = version === 'v1';
    const lastSignature = isV1 ? this.v1LastProcessedSignature : this.v2LastProcessedSignature;

    // Get signatures for program
    const signatures = await this.connection.getSignaturesForAddress(
      programId,
      {
        limit: 50,
        before: lastSignature || undefined,
      }
    );

    if (signatures.length === 0) {
      return;
    }

    console.log(`📥 [${version}] Found ${signatures.length} new transactions`);

    // Process in reverse (oldest first)
    for (const sig of signatures.reverse()) {
      try {
        await this.processTransaction(sig.signature, sig.slot, sig.blockTime || null, programId, version);
      } catch (error) {
        console.error(`[${version}] Error processing ${sig.signature}:`, error);
      }
    }

    // Update cursor
    const latest = signatures[0];
    if (isV1) {
      this.v1LastProcessedSignature = latest.signature;
      this.v1LastProcessedSlot = latest.slot;
    } else {
      this.v2LastProcessedSignature = latest.signature;
      this.v2LastProcessedSlot = latest.slot;
    }

    await pool.query(
      'UPDATE indexer_cursor SET "lastProcessedSignature" = $1, "lastProcessedSlot" = $2, "lastIndexedAt" = NOW() WHERE "programId" = $3',
      [latest.signature, latest.slot, programId.toString()]
    );
  }

  private async processTransaction(signature: string, slot: number, blockTime: number | null, programId: PublicKey, version: string) {
    const tx = await this.connection.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
    });

    if (!tx || !tx.meta) {
      return;
    }

    const logs = tx.meta.logMessages || [];
    const timestamp = blockTime ? new Date(blockTime * 1000) : new Date();

    // Detect instruction type from logs
    const instructionType = this.detectInstructionType(logs, version);

    if (!instructionType) {
      return;
    }

    console.log(`  📝 [${version}] ${instructionType.toUpperCase()} - ${signature.slice(0, 8)}...`);

    if (version === 'v1') {
      // V1: Extract escrow address
      const escrowAddress = await this.extractEscrowAddress(tx, programId);
      if (!escrowAddress) return;

      switch (instructionType) {
        case 'create_escrow':
          await this.handleCreateEscrow(signature, escrowAddress, slot, timestamp, version);
          break;
        case 'lock_for_taker':
          await this.handleLockForTaker(signature, escrowAddress, slot, timestamp);
          break;
        case 'release_to_taker':
          await this.handleReleaseToTaker(signature, escrowAddress, slot, timestamp);
          break;
        case 'refund_to_maker':
          await this.handleRefundToMaker(signature, escrowAddress, slot, timestamp);
          break;
      }
    } else {
      // V2: Handle lane operations (don't need trade address)
      if (instructionType === 'create_lane' || instructionType === 'fund_lane' || instructionType === 'withdraw_lane') {
        await this.handleV2LaneOperation(signature, slot, timestamp, instructionType, tx);
        return;
      }

      // V2: Extract trade address for trade operations
      const tradeAddress = await this.extractV2TradeAddress(tx, programId);

      switch (instructionType) {
        case 'create_trade':
          if (tradeAddress) await this.handleV2CreateTrade(signature, tradeAddress, slot, timestamp, version, tx);
          break;
        case 'lock_escrow':
          if (tradeAddress) await this.handleV2LockEscrow(signature, tradeAddress, slot, timestamp, tx);
          break;
        case 'release_escrow':
          if (tradeAddress) await this.handleV2ReleaseEscrow(signature, tradeAddress, slot, timestamp);
          break;
        case 'refund_escrow':
          if (tradeAddress) await this.handleV2RefundEscrow(signature, tradeAddress, slot, timestamp);
          break;
        case 'match_offer':
        case 'match_offer_lane':
          // These create a trade atomically - handle like create_trade
          if (tradeAddress) await this.handleV2MatchOffer(signature, tradeAddress, slot, timestamp, version, tx, instructionType);
          break;
      }
    }
  }

  private detectInstructionType(logs: string[], version: string): string | null {
    for (const log of logs) {
      if (version === 'v1') {
        if (log.includes('Instruction: CreateEscrow')) return 'create_escrow';
        if (log.includes('Instruction: LockForTaker')) return 'lock_for_taker';
        if (log.includes('Instruction: ReleaseToTaker')) return 'release_to_taker';
        if (log.includes('Instruction: RefundToMaker')) return 'refund_to_maker';
      } else {
        // V2.2 Protocol instructions
        if (log.includes('Instruction: CreateTrade')) return 'create_trade';
        if (log.includes('Instruction: LockEscrow')) return 'lock_escrow';
        if (log.includes('Instruction: ReleaseEscrow')) return 'release_escrow';
        if (log.includes('Instruction: RefundEscrow')) return 'refund_escrow';
        // Lane and matching instructions
        if (log.includes('Instruction: MatchOffer')) return 'match_offer';
        if (log.includes('Instruction: MatchOfferAndLockFromLane')) return 'match_offer_lane';
        if (log.includes('Instruction: CreateLane')) return 'create_lane';
        if (log.includes('Instruction: FundLane')) return 'fund_lane';
        if (log.includes('Instruction: WithdrawLane')) return 'withdraw_lane';
      }
    }
    return null;
  }

  private async extractEscrowAddress(tx: any, programId: PublicKey): Promise<string | null> {
    // The V1 Escrow account has a specific discriminator [31, 213, 123, 187, 186, 22, 218, 155]
    const escrowDiscriminator = Buffer.from([31, 213, 123, 187, 186, 22, 218, 155]);
    const accounts = tx.transaction.message.accountKeys;

    for (const account of accounts) {
      try {
        const pubkey = typeof account === 'string' ? account : account.pubkey.toString();
        const accountInfo = await this.connection.getAccountInfo(new PublicKey(pubkey));

        if (accountInfo && accountInfo.owner.toString() === programId.toString()) {
          // Check if discriminator matches
          const dataDiscriminator = accountInfo.data.slice(0, 8);
          if (dataDiscriminator.equals(escrowDiscriminator)) {
            return pubkey;
          }
        }
      } catch (error) {
        continue;
      }
    }

    return null;
  }

  private async extractV2TradeAddress(tx: any, programId: PublicKey): Promise<string | null> {
    // The V2 Trade account discriminator can be calculated from "Trade"
    // Use anchor's discriminator calculation
    const accounts = tx.transaction.message.accountKeys;

    for (const account of accounts) {
      try {
        const pubkey = typeof account === 'string' ? account : account.pubkey.toString();
        const accountInfo = await this.connection.getAccountInfo(new PublicKey(pubkey));

        if (accountInfo && accountInfo.owner.toString() === programId.toString()) {
          // Try to decode as Trade account
          if (this.v2Coder) {
            try {
              const decoded = this.v2Coder.decode('Trade', accountInfo.data);
              if (decoded) {
                return pubkey;
              }
            } catch {
              // Not a Trade account, continue
            }
          } else {
            // Without coder, we need to check account size
            // Trade account is: 8 (discriminator) + 32 (creator) + 32 (counterparty) + 8 (tradeId) + 32 (mint) + 8 (amount) + 1 (status) + 2 (feeBps) + 1 (escrowBump) + 1 (bump) + 8 (createdAt) + 8 (lockedAt) + 8 (settledAt) + 1 (side) = 150 bytes
            if (accountInfo.data.length === 150) {
              return pubkey;
            }
          }
        }
      } catch (error) {
        continue;
      }
    }

    return null;
  }

  private async handleCreateEscrow(signature: string, escrowAddress: string, slot: number, timestamp: Date, version: string) {
    try {
      // Fetch escrow account data
      const accountInfo = await this.connection.getAccountInfo(new PublicKey(escrowAddress));

      if (!accountInfo) {
        console.log('  ⚠️ Escrow account not found');
        return;
      }

      // Parse escrow data (simplified - in production use Anchor deserialization)
      const escrow = await this.parseEscrowAccount(accountInfo.data);

      // Insert trade into blockchain_trades table (Prisma schema)
      const result = await pool.query(
        `INSERT INTO blockchain_trades (
          id, "escrowAddress", "dealId", signature,
          "merchantPubkey", "buyerPubkey", "arbiterPubkey", "treasuryPubkey",
          "mintAddress", amount, "feeBps",
          status, "createdSlot", "createdAt", "updatedAt"
        ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
        ON CONFLICT ("escrowAddress") DO NOTHING
        RETURNING id`,
        [
          escrowAddress,
          escrow.dealId,
          signature,
          escrow.maker,
          escrow.taker === PublicKey.default.toString() ? null : escrow.taker,
          escrow.arbiter,
          escrow.treasury,
          escrow.mint,
          escrow.amount.toString(),
          escrow.feeBps,
          'funded',
          slot,
          timestamp,
        ]
      );

      if (result.rows.length > 0) {
        // Insert event with the new trade ID
        await this.insertEvent(escrowAddress, 'created', signature, slot, timestamp, result.rows[0].id);
        console.log(`    ✅ Trade created: ${escrow.amount} tokens`);
      }
    } catch (error) {
      console.error('  ❌ Error handling create_escrow:', error);
    }
  }

  private async handleLockForTaker(signature: string, escrowAddress: string, slot: number, timestamp: Date) {
    try {
      const accountInfo = await this.connection.getAccountInfo(new PublicKey(escrowAddress));
      if (!accountInfo) return;

      const escrow = await this.parseEscrowAccount(accountInfo.data);

      await pool.query(
        `UPDATE blockchain_trades
        SET status = 'locked', "buyerPubkey" = $1, "lockedSlot" = $2, "lockedAt" = $3, "updatedAt" = NOW()
        WHERE "escrowAddress" = $4`,
        [escrow.taker, slot, timestamp, escrowAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM blockchain_trades WHERE "escrowAddress" = $1', [escrowAddress]);
      if (tradeResult.rows.length > 0) {
        await this.insertEvent(escrowAddress, 'locked', signature, slot, timestamp, tradeResult.rows[0].id);
        console.log(`    ✅ Trade locked by ${escrow.taker.slice(0, 8)}...`);
      }
    } catch (error) {
      console.error('  ❌ Error handling lock_for_taker:', error);
    }
  }

  private async handleReleaseToTaker(signature: string, escrowAddress: string, slot: number, timestamp: Date) {
    try {
      await pool.query(
        `UPDATE blockchain_trades
        SET status = 'released', "releasedSlot" = $1, "releasedAt" = $2, "updatedAt" = NOW()
        WHERE "escrowAddress" = $3`,
        [slot, timestamp, escrowAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM blockchain_trades WHERE "escrowAddress" = $1', [escrowAddress]);
      if (tradeResult.rows.length > 0) {
        await this.insertEvent(escrowAddress, 'released', signature, slot, timestamp, tradeResult.rows[0].id);
        console.log(`    ✅ Trade released`);
      }
    } catch (error) {
      console.error('  ❌ Error handling release_to_taker:', error);
    }
  }

  private async handleRefundToMaker(signature: string, escrowAddress: string, slot: number, timestamp: Date) {
    try {
      await pool.query(
        `UPDATE blockchain_trades
        SET status = 'refunded', "updatedAt" = NOW()
        WHERE "escrowAddress" = $1`,
        [escrowAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM blockchain_trades WHERE "escrowAddress" = $1', [escrowAddress]);
      if (tradeResult.rows.length > 0) {
        await this.insertEvent(escrowAddress, 'refunded', signature, slot, timestamp, tradeResult.rows[0].id);
        console.log(`    ✅ Trade refunded`);
      }
    } catch (error) {
      console.error('  ❌ Error handling refund_to_maker:', error);
    }
  }

  private async parseEscrowAccount(data: Buffer): Promise<any> {
    // Use Anchor's BorshAccountsCoder to properly deserialize
    const decoded = this.v1Coder.decode('Escrow', data);

    if (!decoded) {
      throw new Error('Failed to decode escrow account');
    }

    // Convert status enum to string
    const statusMap = ['funded', 'locked', 'released', 'refunded'];
    const statusIndex = Object.keys(decoded.status)[0];
    const statusStr = statusMap[parseInt(statusIndex)] || 'funded';

    // dealId is already a Uint8Array/Buffer
    const dealIdHex = decoded.dealId ?
      (Buffer.isBuffer(decoded.dealId) ? decoded.dealId : Buffer.from(decoded.dealId)).toString('hex') :
      '';

    const result = {
      version: decoded.version || 0,
      dealId: dealIdHex,
      maker: decoded.maker.toString(),
      taker: decoded.taker.toString(),
      arbiter: decoded.arbiter.toString(),
      treasury: decoded.treasury.toString(),
      mint: decoded.mint.toString(),
      amount: decoded.amount || BigInt(0),
      feeBps: decoded.feeBps || 0,
      status: statusStr,
    };

    console.log(`    📊 Parsed: ${result.amount} tokens, fee ${result.feeBps}bps, mint ${result.mint.slice(0, 8)}...`);
    return result;
  }

  private parseV2TradeAccount(data: Buffer): any {
    // Manual parsing if coder is unavailable
    // Trade struct layout:
    // 8 bytes: discriminator
    // 32 bytes: creator (PublicKey)
    // 32 bytes: counterparty (PublicKey)
    // 8 bytes: tradeId (u64)
    // 32 bytes: mint (PublicKey)
    // 8 bytes: amount (u64)
    // 1 byte: status enum
    // 2 bytes: feeBps (u16)
    // 1 byte: escrowBump
    // 1 byte: bump
    // 8 bytes: createdAt (i64)
    // 8 bytes: lockedAt (i64)
    // 8 bytes: settledAt (i64)
    // 1 byte: side enum

    let offset = 8; // Skip discriminator

    const creator = new PublicKey(data.slice(offset, offset + 32));
    offset += 32;

    const counterparty = new PublicKey(data.slice(offset, offset + 32));
    offset += 32;

    const tradeId = data.readBigUInt64LE(offset);
    offset += 8;

    const mint = new PublicKey(data.slice(offset, offset + 32));
    offset += 32;

    const amount = data.readBigUInt64LE(offset);
    offset += 8;

    const statusByte = data.readUInt8(offset);
    offset += 1;

    const feeBps = data.readUInt16LE(offset);
    offset += 2;

    return {
      creator,
      counterparty,
      tradeId,
      mint,
      amount,
      status: { [statusByte]: {} }, // 0=Created, 1=Locked, 2=Released, 3=Refunded
      feeBps,
    };
  }

  private async handleV2CreateTrade(signature: string, tradeAddress: string, slot: number, timestamp: Date, version: string, tx: any) {
    try {
      // Fetch trade account data
      const accountInfo = await this.connection.getAccountInfo(new PublicKey(tradeAddress));

      if (!accountInfo) {
        console.log('  ⚠️ Trade account not found');
        return;
      }

      // Parse trade data using V2 coder or manual parsing
      let trade;
      if (this.v2Coder) {
        try {
          trade = this.v2Coder.decode('Trade', accountInfo.data);
        } catch (error) {
          console.log('  ℹ️ Coder failed, using manual parsing');
          trade = this.parseV2TradeAccount(accountInfo.data);
        }
      } else {
        trade = this.parseV2TradeAccount(accountInfo.data);
      }

      if (!trade) {
        throw new Error('Failed to decode trade account');
      }

      // Extract lane_id from transaction logs/events if available
      let laneId = 0;
      const logs = tx.meta.logMessages || [];

      // Try to find lane_id in event data
      // The TradeCreatedEvent doesn't have laneId, but we can check if this trade
      // was created with an offer that has a laneId
      // For now, set to 0 and will be updated on lock if lane is used

      // Convert status
      const statusMap = ['funded', 'locked', 'released', 'refunded'];
      const statusKey = Object.keys(trade.status || {})[0] || '0';
      const statusIndex = statusKey === 'created' ? 0 : statusKey === 'locked' ? 1 : statusKey === 'released' ? 2 : statusKey === 'refunded' ? 3 : 0;
      const statusStr = statusMap[statusIndex] || 'funded';

      // Insert trade into v2_trades table (Prisma schema)
      const result = await pool.query(
        `INSERT INTO v2_trades (
          id, "tradePda", "tradeId", "creatorWallet", "counterpartyWallet",
          mint, amount, side, status, "laneId", "feeBps",
          "matchTxSignature", "createdAt"
        ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT ("tradePda") DO NOTHING
        RETURNING id`,
        [
          tradeAddress,
          parseInt(trade.tradeId.toString()),
          trade.creator.toString(),
          trade.counterparty.toString() === PublicKey.default.toString() ? null : trade.counterparty.toString(),
          trade.mint.toString(),
          trade.amount.toString(),
          'buy', // Default side, will be updated from event data if available
          statusStr,
          laneId,
          trade.feeBps,
          signature,
          timestamp,
        ]
      );

      if (result.rows.length > 0) {
        // V2 trades don't use trade_events table - status changes tracked in v2_trades directly
        console.log(`    ✅ [v2.2] Trade created: ${trade.amount} tokens, tradeId: ${trade.tradeId}`);
      }
    } catch (error) {
      console.error('  ❌ Error handling v2 create_trade:', error);
    }
  }

  private async handleV2LockEscrow(signature: string, tradeAddress: string, slot: number, timestamp: Date, tx: any) {
    try {
      const accountInfo = await this.connection.getAccountInfo(new PublicKey(tradeAddress));
      if (!accountInfo) return;

      let trade;
      if (this.v2Coder) {
        try {
          trade = this.v2Coder.decode('Trade', accountInfo.data);
        } catch (error) {
          trade = this.parseV2TradeAccount(accountInfo.data);
        }
      } else {
        trade = this.parseV2TradeAccount(accountInfo.data);
      }
      if (!trade) return;

      // Try to extract lane_id from the transaction
      // In V2, lane_id might be in the instruction data or logs
      let laneId = 0;
      const logs = tx.meta.logMessages || [];

      // Look for lane references in logs
      for (const log of logs) {
        const match = log.match(/lane[:\s]+(\d+)/i);
        if (match) {
          laneId = parseInt(match[1]);
          break;
        }
      }

      await pool.query(
        `UPDATE v2_trades
        SET status = 'locked', "counterpartyWallet" = $1, "lockedAt" = $2, "lockTxSignature" = $3, "laneId" = $4
        WHERE "tradePda" = $5`,
        [trade.counterparty.toString(), timestamp, signature, laneId, tradeAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM v2_trades WHERE "tradePda" = $1', [tradeAddress]);
      if (tradeResult.rows.length > 0) {
        console.log(`    ✅ [v2.2] Trade locked by ${trade.counterparty.toString().slice(0, 8)}... (lane: ${laneId})`);
      }
    } catch (error) {
      console.error('  ❌ Error handling v2 lock_escrow:', error);
    }
  }

  private async handleV2ReleaseEscrow(signature: string, tradeAddress: string, slot: number, timestamp: Date) {
    try {
      await pool.query(
        `UPDATE v2_trades
        SET status = 'released', "settledAt" = $1, "releaseTxSignature" = $2
        WHERE "tradePda" = $3`,
        [timestamp, signature, tradeAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM v2_trades WHERE "tradePda" = $1', [tradeAddress]);
      if (tradeResult.rows.length > 0) {
        console.log(`    ✅ [v2.2] Trade released`);
      }
    } catch (error) {
      console.error('  ❌ Error handling v2 release_escrow:', error);
    }
  }

  private async handleV2RefundEscrow(signature: string, tradeAddress: string, slot: number, timestamp: Date) {
    try {
      await pool.query(
        `UPDATE v2_trades
        SET status = 'refunded', "refundTxSignature" = $1
        WHERE "tradePda" = $2`,
        [signature, tradeAddress]
      );

      const tradeResult = await pool.query('SELECT id FROM v2_trades WHERE "tradePda" = $1', [tradeAddress]);
      if (tradeResult.rows.length > 0) {
        console.log(`    ✅ [v2.2] Trade refunded`);
      }
    } catch (error) {
      console.error('  ❌ Error handling v2 refund_escrow:', error);
    }
  }

  private async handleV2MatchOffer(signature: string, tradeAddress: string, slot: number, timestamp: Date, version: string, tx: any, instructionType: string) {
    try {
      // Match offer creates and locks a trade atomically
      const accountInfo = await this.connection.getAccountInfo(new PublicKey(tradeAddress));
      if (!accountInfo) {
        console.log('  ⚠️ Trade account not found for match');
        return;
      }

      let trade;
      if (this.v2Coder) {
        try {
          trade = this.v2Coder.decode('Trade', accountInfo.data);
        } catch (error) {
          trade = this.parseV2TradeAccount(accountInfo.data);
        }
      } else {
        trade = this.parseV2TradeAccount(accountInfo.data);
      }

      if (!trade) return;

      // Extract lane ID from logs if available
      let laneId = 0;
      const logs = tx.meta.logMessages || [];
      for (const log of logs) {
        const match = log.match(/lane[:\s]+(\d+)/i);
        if (match) {
          laneId = parseInt(match[1]);
          break;
        }
      }

      // Status is already 'locked' for matched offers
      const result = await pool.query(
        `INSERT INTO v2_trades (
          id, "tradePda", "tradeId", "creatorWallet", "counterpartyWallet",
          mint, amount, side, status, "laneId", "feeBps",
          "matchTxSignature", "createdAt", "lockedAt"
        ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'locked', $8, $9, $10, $11, $11)
        ON CONFLICT ("tradePda") DO UPDATE SET
          status = 'locked',
          "counterpartyWallet" = EXCLUDED."counterpartyWallet",
          "lockedAt" = EXCLUDED."lockedAt",
          "laneId" = EXCLUDED."laneId"
        RETURNING id`,
        [
          tradeAddress,
          parseInt(trade.tradeId.toString()),
          trade.creator.toString(),
          trade.counterparty.toString() === PublicKey.default.toString() ? null : trade.counterparty.toString(),
          trade.mint.toString(),
          trade.amount.toString(),
          'buy',
          laneId,
          trade.feeBps,
          signature,
          timestamp,
        ]
      );

      if (result.rows.length > 0) {
        const isLane = instructionType === 'match_offer_lane';
        console.log(`    ✅ [v2.2] Trade matched${isLane ? ' (from lane)' : ''}: ${trade.amount} tokens, tradeId: ${trade.tradeId}${isLane ? `, lane: ${laneId}` : ''}`);
      }
    } catch (error) {
      console.error('  ❌ Error handling v2 match_offer:', error);
    }
  }

  private async handleV2LaneOperation(signature: string, slot: number, timestamp: Date, instructionType: string, tx: any) {
    try {
      // Extract lane information from transaction accounts and logs
      const logs = tx.meta.logMessages || [];
      let laneId = 0;
      let merchantWallet = '';
      let lanePda = '';
      let amount = null;
      let mint = '';

      // Extract lane ID and other info from logs
      // Format: "Program log: Lane created: id=102, merchant=7zryn4WyjQ2rHsRAJ4Stagk81QjczHTerEsDg7DSX93K, min=1000000000, max=5000000000"
      // Or: "Program log: Lane funded: id=102, amount=5000000000"
      for (const log of logs) {
        // Try to match "id=XXX" format first
        const idMatch = log.match(/\bid[=:]\s*(\d+)/i);
        if (idMatch) {
          laneId = parseInt(idMatch[1]);
        }

        // Extract merchant from logs if present
        const merchantMatch = log.match(/merchant[=:]\s*([A-Za-z0-9]{32,44})/i);
        if (merchantMatch && !merchantWallet) {
          merchantWallet = merchantMatch[1];
        }

        // Extract amount from logs if present
        const amountMatch = log.match(/amount[=:]\s*(\d+)/i);
        if (amountMatch) {
          amount = amountMatch[1];
        }
      }

      // Extract accounts from transaction - getParsedTransaction returns objects with pubkey field
      const accounts = tx.transaction.message.accountKeys || [];
      if (accounts.length > 0) {
        const acc0 = accounts[0];
        // Handle both string format and object format with pubkey field
        const wallet = (typeof acc0 === 'string') ? acc0 : (acc0?.pubkey || acc0?.toBase58?.() || acc0?.toString?.() || '');
        if (!merchantWallet && wallet) {
          merchantWallet = wallet;
        }
      }
      if (accounts.length > 1) {
        const acc1 = accounts[1];
        // Lane PDA is typically the second account
        lanePda = (typeof acc1 === 'string') ? acc1 : (acc1?.pubkey || acc1?.toBase58?.() || acc1?.toString?.() || '');
      }

      // Get mint from transaction if available
      for (const account of accounts) {
        const pubkey = (typeof account === 'string') ? account : (account?.pubkey || account?.toBase58?.() || account?.toString?.() || '');
        // USDC mint on devnet or mainnet
        if (pubkey === 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr' ||
            pubkey === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' ||
            pubkey === 'FT8zRmLcsbNvqjCMSiwQC5GdkZfGtsoj8r5k19H65X9Z') {
          mint = pubkey;
        }
      }

      // Map instruction type to operation name
      const operationMap: { [key: string]: string } = {
        'create_lane': 'CreateLane',
        'fund_lane': 'FundLane',
        'withdraw_lane': 'WithdrawLane'
      };
      const operation = operationMap[instructionType] || instructionType;

      // Insert lane operation into database
      const result = await pool.query(
        `INSERT INTO lane_operations (
          id, "laneId", "merchantWallet", "lanePda", operation, amount, mint,
          signature, slot, "blockTime", "createdAt"
        ) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
        ON CONFLICT (signature) DO NOTHING
        RETURNING id`,
        [laneId, merchantWallet, lanePda, operation, amount, mint, signature, slot, timestamp]
      );

      if (result.rows.length > 0) {
        console.log(`    ✅ [v2.2] Lane operation stored: ${operation} - lane ${laneId} - merchant ${merchantWallet.slice(0, 8)}... - ${signature.slice(0, 8)}...`);
      } else {
        console.log(`    📝 [v2.2] Lane operation (duplicate): ${operation} - ${signature.slice(0, 8)}...`);
      }
    } catch (error) {
      console.error('  ❌ Error handling lane operation:', error);
    }
  }

  private async insertEvent(escrowAddress: string, eventType: string, signature: string, slot: number, timestamp: Date, tradeId?: string) {
    // Only insert events for V1 blockchain_trades (they have trade_events relation)
    // For V2, we track status changes directly in v2_trades table
    if (!tradeId) {
      // Try to find the trade ID from escrowAddress
      const result = await pool.query('SELECT id FROM blockchain_trades WHERE "escrowAddress" = $1', [escrowAddress]);
      if (result.rows.length === 0) return;
      tradeId = result.rows[0].id;
    }

    await pool.query(
      `INSERT INTO trade_events (
        id, "tradeId", "escrowAddress", "eventType", signature, slot, "blockTime", signer, logs, "createdAt"
      ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, '', '{}', NOW())
      ON CONFLICT DO NOTHING`,
      [tradeId, escrowAddress, eventType, signature, slot, timestamp]
    );
  }
}

// ============================================
// START INDEXER
// ============================================

const indexer = new BlipScanIndexer();
indexer.start().catch(console.error);

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n👋 Shutting down...');
  await pool.end();
  process.exit(0);
});
