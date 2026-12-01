const DeliveryEvent = require('../models/DeliveryEvent');

/**
 * ScoringEngine — single source-of-truth for cricket scoring logic.
 * Used by the delivery route, undo/recalculate, and tests.
 */
class ScoringEngine {

  /**
   * Determine whether a delivery is legal.
   * Wides and no-balls are illegal; everything else is legal.
   */
  isLegalDelivery(deliveryData) {
    if (deliveryData.isLegalDelivery !== undefined) return deliveryData.isLegalDelivery;
    return !['wide', 'noBall'].includes(deliveryData.extraType);
  }

  /**
   * Map delivery extraType (camelCase singular) → innings.extras key (camelCase plural)
   */
  static EXTRAS_FIELD_MAP = {
    wide:   'wides',
    noBall: 'noBalls',
    bye:    'byes',
    legBye: 'legByes',
  };

  /**
   * Apply a single DeliveryEvent to the innings state (mutates innings).
   * This is the authoritative scoring function — used in live delivery
   * recording AND in replay after undo.
   *
   * @param {Object} innings  - current innings sub-document (mutated in place)
   * @param {Object} ev       - DeliveryEvent document (or plain object with the same shape)
   * @param {number} oversPerInnings - match.oversPerInnings
   */
  applyDelivery(innings, ev, oversPerInnings) {
    const runsOffBat = ev.runsOffBat || 0;
    const extraRuns  = ev.extraRuns  || 0;
    const extraType  = ev.extraType  || null;
    const isLegal    = ev.isLegalDelivery;

    // ── 1. total runs ────────────────────────────────────────────────────
    let deliveryTotal = runsOffBat + extraRuns;
    if (extraType === 'wide' || extraType === 'noBall') {
      deliveryTotal += 1; // penalty run
    }
    innings.total += deliveryTotal;

    // ── 2. extras breakdown ──────────────────────────────────────────────
    if (extraType) {
      const extrasKey = ScoringEngine.EXTRAS_FIELD_MAP[extraType] || extraType;
      if (extraType === 'wide' || extraType === 'noBall') {
        innings.extras[extrasKey] = (innings.extras[extrasKey] || 0) + 1 + extraRuns;
      } else {
        innings.extras[extrasKey] = (innings.extras[extrasKey] || 0) + extraRuns;
      }
    }

    // ── 3. batter stats ──────────────────────────────────────────────────
    if (extraType !== 'wide') {
      const striker = innings.batters.find(b => b.playerId === ev.strikerId);
      if (striker) {
        striker.ballsFaced += 1;
        striker.runs += runsOffBat;
        if (runsOffBat === 4) striker.fours += 1;
        if (runsOffBat === 6) striker.sixes += 1;
      }
    }

    // ── 4. bowler stats ──────────────────────────────────────────────────
    const bowler = innings.bowlers.find(b => b.playerId === ev.bowlerId);
    if (bowler) {
      if (isLegal) {
        bowler.legalBallsBowled += 1;
        const completedOvers = Math.floor(bowler.legalBallsBowled / 6);
        const remainingBalls = bowler.legalBallsBowled % 6;
        bowler.oversBowled = `${completedOvers}.${remainingBalls}`;
      }
      // Runs conceded: NOT byes/leg-byes
      if (extraType !== 'bye' && extraType !== 'legBye') {
        bowler.runsConceded += deliveryTotal;
      }
      if (extraType === 'wide')   bowler.widesBowled   = (bowler.widesBowled || 0) + 1;
      if (extraType === 'noBall') bowler.noBallsBowled = (bowler.noBallsBowled || 0) + 1;

      if (ev.isWicket) {
        // Run-outs don't credit the bowler
        const wicketType = (ev.wicket?.type || '').toLowerCase();
        const noCredit = ['runout', 'run out', 'obstructing the field'].some(
          t => wicketType.includes(t)
        );
        if (!noCredit) bowler.wickets += 1;
      }
    }

    // ── 5. legal balls & overs ───────────────────────────────────────────
    if (isLegal) {
      innings.legalBalls += 1;
    }
    const completedOvers = Math.floor(innings.legalBalls / 6);
    const remainingBalls = innings.legalBalls % 6;
    innings.overs = `${completedOvers}.${remainingBalls}`;

    // ── 6. wicket ────────────────────────────────────────────────────────
    if (ev.isWicket && ev.wicket) {
      innings.wickets += 1;
      const dismissedId = ev.wicket.dismissedBatterId || ev.strikerId;
      const dismissed = innings.batters.find(b => b.playerId === dismissedId);
      if (dismissed) {
        dismissed.isOut = true;
        dismissed.dismissalType = ev.wicket.type;
        if (ev.wicket.dismissedBowler) {
          dismissed.dismissalBowler = ev.wicket.dismissedBowler;
        } else {
          const b = innings.bowlers.find(bw => bw.playerId === ev.bowlerId);
          if (b) dismissed.dismissalBowler = b.displayName;
        }
        if (ev.wicket.fielderId) dismissed.dismissalFielder = ev.wicket.fielderId;
      }

      // Vacate the dismissed batter's slot BEFORE strike/over rotation
      if (innings.activeStrikerId === dismissedId) {
        innings.activeStrikerId = null;
      } else if (innings.activeNonStrikerId === dismissedId) {
        innings.activeNonStrikerId = null;
      }

      innings.needNewBatter = true;
      if (innings.wickets >= 10) {
        innings.status = 'COMPLETED';
      }
    }

    // ── 7. strike rotation ───────────────────────────────────────────────
    // Two independent steps:
    //   Step A: Swap ends if batters ran odd runs (runsOffBat + extraRuns).
    //   Step B: Swap ends again when the 6th legal ball completes an over.
    // Result on 6th ball:
    //   - Odd runs (1, 3)  -> swaps twice -> same batter keeps strike
    //   - Even runs (0,2,4,6) -> swaps once -> other batter gets strike
    const totalRunsForRotation = runsOffBat + extraRuns;
    const isEndOfOver = isLegal && innings.legalBalls % 6 === 0;

    if (totalRunsForRotation % 2 === 1) {
      const temp = innings.activeStrikerId;
      innings.activeStrikerId = innings.activeNonStrikerId;
      innings.activeNonStrikerId = temp;
    }

    if (isEndOfOver) {
      const temp = innings.activeStrikerId;
      innings.activeStrikerId = innings.activeNonStrikerId;
      innings.activeNonStrikerId = temp;
      innings.needNewBowler = true;
    }

    // ── 8. last ball summary ─────────────────────────────────────────────
    const ballObj = {
      runs: runsOffBat,
      extraType: extraType || null,
      extraRuns,
      isWicket: ev.isWicket || false,
      isLegal,
      type: ev.isWicket
        ? 'wicket'
        : extraType
        ? extraType
        : runsOffBat === 0
        ? 'dot'
        : runsOffBat === 4 || runsOffBat === 6
        ? 'boundary'
        : 'run',
    };
    innings.lastBallSummary.push(ballObj);
    if (innings.lastBallSummary.length > 30) {
      innings.lastBallSummary.shift();
    }

    // ── 9. innings completion (overs exhausted) ──────────────────────────
    if (oversPerInnings > 0 && innings.legalBalls >= oversPerInnings * 6) {
      innings.status = 'COMPLETED';
    }
  }

  /**
   * Re-derive full innings state by replaying all DeliveryEvents.
   *
   * @param {Object} match         - match document
   * @param {number} inningsNumber - 1 or 2
   * @param {Object} [targetInnings] - optional explicit innings object (for Super Overs)
   * @returns {Object} innings sub-document (mutated)
   */
  async recalculateInnings(match, inningsNumber, targetInnings = null) {
    const innings = targetInnings || (inningsNumber === 1 ? match.innings1 : match.innings2);
    const oversLimit = match.status === 'SUPER_OVER' ? 1 : match.oversPerInnings;

    // Reset running totals
    innings.total = 0;
    innings.wickets = 0;
    innings.legalBalls = 0;
    innings.overs = '0.0';
    innings.extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 };
    innings.lastBallSummary = [];
    innings.needNewBatter = false;
    innings.needNewBowler = false;

    // Reset batter stats (keep identity fields)
    for (const b of innings.batters) {
      b.runs = 0;
      b.ballsFaced = 0;
      b.fours = 0;
      b.sixes = 0;
      b.isOut = false;
      b.dismissalType = undefined;
      b.dismissalBowler = undefined;
      b.dismissalFielder = undefined;
    }

    // Reset bowler stats
    for (const b of innings.bowlers) {
      b.legalBallsBowled = 0;
      b.oversBowled = '0';
      b.maidens = 0;
      b.runsConceded = 0;
      b.wickets = 0;
      b.widesBowled = 0;
      b.noBallsBowled = 0;
    }

    // Restore opening striker/non-striker/bowler
    if (innings.batters.length >= 2) {
      innings.activeStrikerId = innings.batters[0].playerId;
      innings.activeNonStrikerId = innings.batters[1].playerId;
    }
    if (innings.bowlers.length >= 1) {
      innings.activeBowlerId = innings.bowlers[0].playerId;
    }

    // Fetch all remaining delivery events for this innings
    const events = await DeliveryEvent.find({
      matchId: match._id,
      inningsNumber,
    }).sort({ sequence: 1 });

    // Track incoming batters if wickets occurred prior to the undone ball
    let nextBatterIdx = 2;

    for (const ev of events) {
      this.applyDelivery(innings, ev, oversLimit);

      if (ev.isWicket && nextBatterIdx < innings.batters.length) {
        const incomingId = innings.batters[nextBatterIdx++].playerId;
        if (!innings.activeStrikerId) {
          innings.activeStrikerId = incomingId;
        } else if (!innings.activeNonStrikerId) {
          innings.activeNonStrikerId = incomingId;
        }
        innings.needNewBatter = false;
      }
    }

    return innings;
  }

  /**
   * Calculate overs string from legal balls count
   */
  calculateOversString(legalBalls) {
    const completedOvers = Math.floor(legalBalls / 6);
    const remainingBalls = legalBalls % 6;
    return `${completedOvers}.${remainingBalls}`;
  }

  /**
   * Calculate run rate (runs per ball)
   */
  calculateRunRate(total, legalBalls) {
    if (legalBalls === 0) return 0;
    return total / legalBalls;
  }

  /**
   * Calculate required run rate for chase (runs per ball)
   */
  calculateRequiredRunRate(target, totalScored, ballsRemaining) {
    const runsNeeded = target - totalScored;
    if (runsNeeded <= 0) return 0;
    if (ballsRemaining === 0) return 0;
    return runsNeeded / ballsRemaining;
  }

  /**
   * Auto-calculate Man of the Match across all played innings.
   * Respects manual override if scorer already locked a custom pick.
   */
  calculateManOfTheMatch(match) {
    if (match.result?.manOfTheMatch?.isManualOverride) {
      return match.result.manOfTheMatch;
    }

    const playerMap = new Map();
    const winnerTeam = match.result?.winner || null;

    const getOrCreatePlayer = (playerId, displayName, teamName) => {
      if (!playerMap.has(playerId)) {
        playerMap.set(playerId, {
          playerId,
          displayName: displayName || playerId,
          teamName,
          runs: 0,
          ballsFaced: 0,
          fours: 0,
          sixes: 0,
          wickets: 0,
          runsConceded: 0,
          legalBallsBowled: 0,
          maidens: 0,
        });
      }
      return playerMap.get(playerId);
    };

    const collectInnings = (inn) => {
      if (!inn) return;
      for (const b of inn.batters || []) {
        const p = getOrCreatePlayer(b.playerId, b.displayName, inn.battingTeamName);
        p.runs += b.runs || 0;
        p.ballsFaced += b.ballsFaced || 0;
        p.fours += b.fours || 0;
        p.sixes += b.sixes || 0;
      }
      for (const bw of inn.bowlers || []) {
        const p = getOrCreatePlayer(bw.playerId, bw.displayName, inn.bowlingTeamName);
        p.wickets += bw.wickets || 0;
        p.runsConceded += bw.runsConceded || 0;
        p.legalBallsBowled += bw.legalBallsBowled || 0;
        p.maidens += bw.maidens || 0;
      }
    };

    collectInnings(match.innings1);
    collectInnings(match.innings2);
    if (Array.isArray(match.superOvers)) {
      match.superOvers.forEach(collectInnings);
    }

    let bestPlayer = null;
    let highestPoints = -Infinity;

    for (const p of playerMap.values()) {
      let points = 0;

      // Batting impact
      points += p.runs * 1;
      points += p.fours * 4;
      points += p.sixes * 6;
      if (p.runs >= 20 && p.ballsFaced > 0) {
        const sr = (p.runs / p.ballsFaced) * 100;
        if (sr >= 150) points += 5;
      }

      // Bowling impact
      points += p.wickets * 20;
      points += p.maidens * 10;
      if (p.legalBallsBowled >= 6) {
        const econ = p.runsConceded / (p.legalBallsBowled / 6);
        if (econ <= 6.0) points += 5;
      }

      // Winning side bonus
      if (winnerTeam && p.teamName === winnerTeam) {
        points += 10;
      }

      if (points > highestPoints) {
        highestPoints = points;
        bestPlayer = p;
      }
    }

    if (!bestPlayer) return null;

    // Build readable highlight summary e.g. "45 (22) & 2/14"
    const parts = [];
    if (bestPlayer.ballsFaced > 0 || bestPlayer.runs > 0) {
      parts.push(`${bestPlayer.runs} (${bestPlayer.ballsFaced})`);
    }
    if (bestPlayer.legalBallsBowled > 0 || bestPlayer.wickets > 0) {
      parts.push(`${bestPlayer.wickets}/${bestPlayer.runsConceded}`);
    }

    return {
      playerId: bestPlayer.playerId,
      displayName: bestPlayer.displayName,
      teamName: bestPlayer.teamName,
      points: Math.round(highestPoints),
      summary: parts.join(' & ') || 'Match Impact',
      isManualOverride: false,
    };
  }
}

module.exports = ScoringEngine;