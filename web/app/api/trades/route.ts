import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/app/lib/db';

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const status = searchParams.get('status');
    const limit = parseInt(searchParams.get('limit') || '20');
    const version = searchParams.get('version'); // 'v1', 'v2', or null for both

    // Combine V1 (blockchain_trades) and V2 (v2_trades) trades
    let query = '';
    const params: any[] = [];

    if (version === 'v1') {
      // V1 trades only
      query = `SELECT
        "escrowAddress" as escrow_address,
        "dealId" as deal_id,
        "merchantPubkey" as merchant_pubkey,
        "buyerPubkey" as buyer_pubkey,
        "arbiterPubkey" as arbiter,
        "treasuryPubkey" as treasury,
        "mintAddress" as mint_address,
        amount::text,
        "feeBps" as fee_bps,
        status,
        "createdAt" as created_at,
        "lockedAt" as locked_at,
        "createdSlot" as created_slot,
        "lockedSlot" as locked_slot,
        "releasedSlot" as released_slot,
        'v1' as protocol_version
      FROM blockchain_trades`;
      if (status) {
        query += ' WHERE status = $1';
        params.push(status);
      }
    } else if (version === 'v2') {
      // V2 trades only
      query = `SELECT
        "tradePda" as escrow_address,
        "tradeId"::text as deal_id,
        "creatorWallet" as merchant_pubkey,
        "counterpartyWallet" as buyer_pubkey,
        NULL as arbiter,
        NULL as treasury,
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
        "laneId" as lane_id
      FROM v2_trades`;
      if (status) {
        query += ' WHERE status = $1';
        params.push(status);
      }
    } else {
      // Both V1 and V2 trades combined
      query = `
        SELECT * FROM (
          SELECT
            "escrowAddress" as escrow_address,
            "dealId" as deal_id,
            "merchantPubkey" as merchant_pubkey,
            "buyerPubkey" as buyer_pubkey,
            "arbiterPubkey" as arbiter,
            "treasuryPubkey" as treasury,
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
            NULL::int as lane_id
          FROM blockchain_trades
          UNION ALL
          SELECT
            "tradePda" as escrow_address,
            "tradeId"::text as deal_id,
            "creatorWallet" as merchant_pubkey,
            "counterpartyWallet" as buyer_pubkey,
            NULL as arbiter,
            NULL as treasury,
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
            "laneId" as lane_id
          FROM v2_trades
        ) combined`;
      if (status) {
        query += ' WHERE status = $1';
        params.push(status);
      }
    }

    query += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1);
    params.push(limit);

    const result = await pool.query(query, params);

    return NextResponse.json({
      trades: result.rows,
      total: result.rowCount,
    });
  } catch (error) {
    console.error('Error fetching trades:', error);
    return NextResponse.json(
      { error: 'Failed to fetch trades' },
      { status: 500 }
    );
  }
}
