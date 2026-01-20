import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/app/lib/db';

export async function GET(
  request: NextRequest,
  { params }: { params: { escrow: string } }
) {
  try {
    const escrowAddress = params.escrow;

    // Try V1 blockchain_trades first
    let result = await pool.query(
      `SELECT
        "escrowAddress" as escrow_address,
        "dealId" as deal_id,
        "merchantPubkey" as merchant_pubkey,
        "buyerPubkey" as buyer_pubkey,
        "arbiterPubkey" as arbiter_pubkey,
        "treasuryPubkey" as treasury_pubkey,
        "mintAddress" as mint_address,
        amount::text,
        "feeBps" as fee_bps,
        status,
        "createdAt" as created_at,
        "lockedAt" as locked_at,
        "createdSlot"::text as created_slot,
        "lockedSlot"::text as locked_slot,
        "releasedSlot"::text as released_slot,
        'v1' as protocol_version,
        NULL as lane_id,
        signature as created_signature
      FROM blockchain_trades WHERE "escrowAddress" = $1`,
      [escrowAddress]
    );

    // If not found in V1, try V2 v2_trades
    if (result.rows.length === 0) {
      result = await pool.query(
        `SELECT
          "tradePda" as escrow_address,
          "tradeId"::text as deal_id,
          "creatorWallet" as merchant_pubkey,
          "counterpartyWallet" as buyer_pubkey,
          NULL as arbiter_pubkey,
          NULL as treasury_pubkey,
          mint as mint_address,
          amount::text,
          "feeBps" as fee_bps,
          status,
          "createdAt" as created_at,
          "lockedAt" as locked_at,
          NULL as created_slot,
          NULL as locked_slot,
          NULL as released_slot,
          'v2.2' as protocol_version,
          "laneId" as lane_id,
          "matchTxSignature" as created_signature,
          "lockTxSignature" as locked_signature,
          "releaseTxSignature" as released_signature,
          "refundTxSignature" as refunded_signature
        FROM v2_trades WHERE "tradePda" = $1`,
        [escrowAddress]
      );
    }

    if (result.rows.length === 0) {
      return NextResponse.json(
        { error: 'Trade not found' },
        { status: 404 }
      );
    }

    return NextResponse.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching trade:', error);
    return NextResponse.json(
      { error: 'Failed to fetch trade' },
      { status: 500 }
    );
  }
}
