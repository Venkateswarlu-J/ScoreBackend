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
<<<<<<< HEAD
      if (extraType === 'wide')   bowler.widesBowled   = (bowler.widesBowled || 0) + 1;
=======
      if (extraType === 'wide')  bowler.widesBowled  = (bowler.widesBowled || 0) + 1;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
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
<<<<<<< HEAD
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

=======
      const dismissed = innings.batters.find(b => b.playerId === ev.wicket.dismissedBatterId);
      if (dismissed) {
        dismissed.isOut = true;
        dismissed.dismissalType = ev.wicket.type;
        // Store bowler name for dismissal display
        if (ev.wicket.dismissedBowler) {
          dismissed.dismissalBowler = ev.wicket.dismissedBowler;
        } else {
          // Look up bowler name from innings bowlers list
          const bowler = innings.bowlers.find(b => b.playerId === ev.bowlerId);
          if (bowler) dismissed.dismissalBowler = bowler.displayName;
        }
        if (ev.wicket.fielderId) dismissed.dismissalFielder = ev.wicket.fielderId;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      innings.needNewBatter = true;
      if (innings.wickets >= 10) {
        innings.status = 'COMPLETED';
      }
    }

    // ── 7. strike rotation ───────────────────────────────────────────────
<<<<<<< HEAD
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
=======
    // After end-of-over: ALWAYS swap (bowler changes ends).
    // Mid-over: swap only on odd total runs.
    // End-of-over + odd runs: only the end-of-over swap should stand
    // (the batters already cross).
    const totalRunsForRotation = runsOffBat + extraRuns;
    const isEndOfOver = isLegal && innings.legalBalls % 6 === 0;

    if (isEndOfOver) {
      // End of over: always swap
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      const temp = innings.activeStrikerId;
      innings.activeStrikerId = innings.activeNonStrikerId;
      innings.activeNonStrikerId = temp;
      innings.needNewBowler = true;
<<<<<<< HEAD
=======
    } else {
      // Mid-over: swap only on odd total
      if (totalRunsForRotation % 2 === 1) {
        const temp = innings.activeStrikerId;
        innings.activeStrikerId = innings.activeNonStrikerId;
        innings.activeNonStrikerId = temp;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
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
<<<<<<< HEAD
   *
   * @param {Object} match         - match document
   * @param {number} inningsNumber - 1 or 2
   * @param {Object} [targetInnings] - optional explicit innings object (for Super Overs)
   * @returns {Object} innings sub-document (mutated)
   */
  async recalculateInnings(match, inningsNumber, targetInnings = null) {
    const innings = targetInnings || (inningsNumber === 1 ? match.innings1 : match.innings2);
    const oversLimit = match.status === 'SUPER_OVER' ? 1 : match.oversPerInnings;
=======
   * Deletes running totals, resets batter/bowler stats, restores opening
   * striker/non-striker/bowler, then replays every remaining event.
   *
   * @param {Object} match         - match document
   * @param {number} inningsNumber - 1 or 2
   * @returns {Object} innings sub-document (mutated)
   */
  async recalculateInnings(match, inningsNumber) {
    const innings = inningsNumber === 1 ? match.innings1 : match.innings2;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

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

<<<<<<< HEAD
    // Restore opening striker/non-striker/bowler
=======
    // Restore opening striker/non-striker/bowler from the first entry of each list
    // (they were set correctly by /setup or /start-innings)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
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

<<<<<<< HEAD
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
=======
    // Replay each event
    for (const ev of events) {
      this.applyDelivery(innings, ev, match.oversPerInnings);
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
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
<<<<<<< HEAD
   * Calculate run rate (runs per ball)
=======
   * Calculate run rate (runs per ball for the test, or runs per over for display)
   * The tests expect runs per ball, so we return that.
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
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
}

<<<<<<< HEAD
module.exports = ScoringEngine;
=======
module.exports = ScoringEngine;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
