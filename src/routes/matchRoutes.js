const express = require('express');
const { nanoid } = require('nanoid');
const Match = require('../models/Match');
const DeliveryEvent = require('../models/DeliveryEvent');
const { generateToken, hashToken, verifyToken } = require('../utils/generateToken');
const { generateIdempotencyKey } = require('../utils/idempotency');
const ScoringEngine = require('../services/scoringEngine');
const authMiddleware = require('../middleware/auth');
const { mutationLimiter, readLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
const scoringEngine = new ScoringEngine();

// Allowed overs formats
<<<<<<< HEAD
const ALLOWED_OVERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 20, 25, 30, 50];
=======
const ALLOWED_OVERS = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 50];
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Broadcast updated match state to everyone in the match room */
function broadcastMatchUpdate(req, match) {
  try {
    const io = req.app.get('io');
    if (io) {
      io.to(`match:${match.publicId}`).emit('scoreUpdate', match.toPublicJSON());
    }
  } catch (_) {
    // Non-fatal; viewers just won't get the push
  }
}

<<<<<<< HEAD
/** Resolve active innings object for LIVE or SUPER_OVER match states */
function getActiveInnings(match) {
  if (match.status === 'SUPER_OVER') {
    const soIndex = match.currentInnings - 1;
    if (match.superOvers && match.superOvers.length > soIndex) {
      return match.superOvers[soIndex];
    }
    if (match.currentInnings === 1 && match.superOver1) return match.superOver1;
    if (match.currentInnings === 2 && match.superOver2) return match.superOver2;
    return null;
  }
  return match.currentInnings === 1 ? match.innings1 : match.innings2;
=======
/**
 * Re-derive full innings state by replaying all remaining DeliveryEvents.
 * Returns the mutated innings object (caller must mark modified + save).
 */
async function recalculateInnings(match, inningsNumber) {
  const innings = inningsNumber === 1 ? match.innings1 : match.innings2;

  // ---- snapshot the opening state we set during /setup or /start-innings ----
  // We preserve: batters list (resetting stats), bowlers list (resetting stats),
  // activeStrikerId / activeNonStrikerId / activeBowlerId as they were at kick-off.
  // We do NOT touch battingTeamId/Name, bowlingTeamId/Name, target, status.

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

  // Restore opening striker/non-striker/bowler from the first entry of each list
  // (they were set correctly by /setup or /start-innings)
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

  // Replay each event
  for (const ev of events) {
    applyDeliveryToInnings(innings, ev, match.oversPerInnings);
  }

  return innings;
}

/**
 * Apply a single DeliveryEvent to the innings state.
 * This is the single source-of-truth for scoring — used both in the
 * live delivery route and in recalculation after undo.
 */
function applyDeliveryToInnings(innings, ev, oversPerInnings) {
  const runsOffBat = ev.runsOffBat || 0;
  const extraRuns = ev.extraRuns || 0;
  const extraType = ev.extraType || null;
  const isLegal = ev.isLegalDelivery;

  // ── 1. total runs ──────────────────────────────────────────────────────────
  let deliveryTotal = runsOffBat + extraRuns;
  if (extraType === 'wide' || extraType === 'noBall') {
    deliveryTotal += 1; // penalty run
  }
  innings.total += deliveryTotal;

  // ── 2. extras breakdown ───────────────────────────────────────────────────
  // Map delivery extraType (camelCase singular) to innings.extras key (camelCase plural)
  const extrasFieldMap = {
    wide:   'wides',
    noBall: 'noBalls',
    bye:    'byes',
    legBye: 'legByes',
  };
  if (extraType) {
    const extrasKey = extrasFieldMap[extraType] || extraType;
    // wides / no-balls: penalty run (1) + any extra runs hit off the delivery
    // byes / leg-byes : just the extra runs (no penalty)
    if (extraType === 'wide' || extraType === 'noBall') {
      innings.extras[extrasKey] = (innings.extras[extrasKey] || 0) + 1 + extraRuns;
    } else {
      innings.extras[extrasKey] = (innings.extras[extrasKey] || 0) + extraRuns;
    }
  }

  // ── 3. batter stats ───────────────────────────────────────────────────────
  if (extraType !== 'wide') {
    // Batter faces the ball (unless it's a wide)
    const striker = innings.batters.find(b => b.playerId === ev.strikerId);
    if (striker) {
      striker.ballsFaced += 1;
      // Runs off bat credit
      striker.runs += runsOffBat;
      if (runsOffBat === 4) striker.fours += 1;
      if (runsOffBat === 6) striker.sixes += 1;
    }
  }

  // ── 4. bowler stats ───────────────────────────────────────────────────────
  const bowler = innings.bowlers.find(b => b.playerId === ev.bowlerId);
  if (bowler) {
    if (isLegal) {
      bowler.legalBallsBowled += 1;
      const completedOvers = Math.floor(bowler.legalBallsBowled / 6);
      const remainingBalls = bowler.legalBallsBowled % 6;
      bowler.oversBowled = `${completedOvers}.${remainingBalls}`;
    }
    // Runs conceded = runs off bat + extras (but NOT byes/leg-byes)
    if (extraType !== 'bye' && extraType !== 'legBye') {
      bowler.runsConceded += deliveryTotal;
    } else {
      // Byes/leg-byes charged to extras, not to bowler
      bowler.runsConceded += 0;
    }
    if (extraType === 'wide') bowler.widesBowled = (bowler.widesBowled || 0) + 1;
    if (extraType === 'noBall') bowler.noBallsBowled = (bowler.noBallsBowled || 0) + 1;
    if (ev.isWicket) {
      // Byes/leg-byes/run-outs don't credit bowler
      const noCredit = ['run out', 'Run Out', 'obstructing the field', 'hit the ball twice'].some(
        t => (ev.wicket?.type || '').toLowerCase().includes(t.toLowerCase())
      );
      if (!noCredit) bowler.wickets += 1;
    }
  }

  // ── 5. legal balls & overs ────────────────────────────────────────────────
  if (isLegal) {
    innings.legalBalls += 1;
  }
  const completedOvers = Math.floor(innings.legalBalls / 6);
  const remainingBalls = innings.legalBalls % 6;
  innings.overs = `${completedOvers}.${remainingBalls}`;

  // ── 6. wicket ─────────────────────────────────────────────────────────────
  if (ev.isWicket && ev.wicket) {
    innings.wickets += 1;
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
    }
    innings.needNewBatter = true;
    if (innings.wickets >= 10) {
      innings.status = 'COMPLETED';
    }
  }

  // ── 7. strike rotation ────────────────────────────────────────────────────
  // First apply run-based rotation, then end-of-over rotation.
  // They must NOT both fire when odd runs on last ball of over —
  // the end-of-over swap is the only one that should stand in that case
  // because the batters cross ends already.
  //
  // Rule: after end-of-over ball, ALWAYS swap (the bowler changes ends).
  //       On normal mid-over balls, swap only on odd total runs.
  const totalRunsForRotation = runsOffBat + extraRuns; // wides don't count for rotation check

  const isEndOfOver = isLegal && innings.legalBalls % 6 === 0;

  if (isEndOfOver) {
    // End of over: always swap (regardless of runs)
    const temp = innings.activeStrikerId;
    innings.activeStrikerId = innings.activeNonStrikerId;
    innings.activeNonStrikerId = temp;
    innings.needNewBowler = true;
  } else {
    // Mid-over: swap only on odd total (off bat + extras, not penalty)
    if (totalRunsForRotation % 2 === 1) {
      const temp = innings.activeStrikerId;
      innings.activeStrikerId = innings.activeNonStrikerId;
      innings.activeNonStrikerId = temp;
    }
  }

  // ── 8. last ball summary (structured object for the frontend) ─────────────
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

  // ── 9. innings completion (overs exhausted) ───────────────────────────────
  if (oversPerInnings > 0 && innings.legalBalls >= oversPerInnings * 6) {
    innings.status = 'COMPLETED';
  }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
}

// ─── routes ───────────────────────────────────────────────────────────────────

/**
 * POST /api/matches
 * Create a new match
<<<<<<< HEAD
=======
 * Supported overs: Super Over (0), 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 50
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
 */
router.post('/', readLimiter, async (req, res, next) => {
  try {
    const { team1, team2, oversPerInnings, venue, date, tournamentId } = req.body;

    if (!team1 || !team2 || oversPerInnings === undefined) {
      return res.status(400).json({ error: 'Team names and overs per innings are required' });
    }

<<<<<<< HEAD
    const overs = Number(oversPerInnings);
    if (!Number.isInteger(overs) || overs < 1 || overs > 100) {
      return res.status(400).json({
        error: 'Invalid overs format',
        message: 'Overs must be a whole number between 1 and 100',
      });
    }

=======
    // Validate overs format
    const overs = parseInt(oversPerInnings);
    if (!ALLOWED_OVERS.includes(overs)) {
      return res.status(400).json({
        error: 'Invalid overs format',
        allowed: ALLOWED_OVERS,
        message: 'Overs must be Super Over (0), 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, or 50'
      });
    }

    // Generate public ID and scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const publicId = nanoid(10);
    const scorerToken = generateToken();
    const scorerTokenHash = hashToken(scorerToken);

<<<<<<< HEAD
=======
    // Create match
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const match = new Match({
      publicId,
      tournamentId: tournamentId || null,
      team1: {
        teamId: null,
        teamName: team1.name || team1,
        players: team1.players || [],
      },
      team2: {
        teamId: null,
        teamName: team2.name || team2,
        players: team2.players || [],
      },
<<<<<<< HEAD
      oversPerInnings: parseInt(oversPerInnings, 10),
=======
      oversPerInnings: parseInt(oversPerInnings),
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      venue: venue || null,
      date: date || null,
      status: 'CREATED',
      tossDetails: {},
      currentInnings: 1,
      innings1: {
        battingTeamId: null,
        bowlingTeamId: null,
        battingTeamName: team1.name || team1,
        bowlingTeamName: team2.name || team2,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        overs: '0.0',
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        activeStrikerId: null,
        activeNonStrikerId: null,
        activeBowlerId: null,
        lastBallSummary: [],
      },
      innings2: {
        battingTeamId: null,
        bowlingTeamId: null,
        battingTeamName: team2.name || team2,
        bowlingTeamName: team1.name || team1,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        overs: '0.0',
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        activeStrikerId: null,
        activeNonStrikerId: null,
        activeBowlerId: null,
        lastBallSummary: [],
      },
      result: { winner: null, resultText: null, margin: null, marginType: null },
      scorerTokenHash,
    });

    await match.save();

    res.status(201).json({
      match: match.toPublicJSON(),
      scorerToken,
      publicUrl: `/match/${publicId}`,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches
 * List matches with filters
 */
router.get('/', readLimiter, async (req, res, next) => {
  try {
    const { status, tournamentId } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (tournamentId) filter.tournamentId = tournamentId;

    const matches = await Match.find(filter).sort({ createdAt: -1 });
<<<<<<< HEAD
    res.json(matches.map(m => m.toPublicJSON()));
=======
    const publicMatches = matches.map(m => m.toPublicJSON());

    res.json(publicMatches);
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches/:matchId
 * Get match by public ID
 */
router.get('/:matchId', readLimiter, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/setup
 * Setup match with toss and opening batters
 */
router.post('/:matchId/setup', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { tossDetails, openingBatters, bowler } = req.body;

    if (!tossDetails || !tossDetails.tossWonBy || !tossDetails.electedTo) {
      return res.status(400).json({ error: 'Toss details required' });
    }

<<<<<<< HEAD
=======
    // Set toss details
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    match.tossDetails = {
      tossWonBy: tossDetails.tossWonBy,
      electedTo: tossDetails.electedTo,
      battingFirst: tossDetails.battingFirst || null,
      bowlingFirst: tossDetails.bowlingFirst || null,
    };

<<<<<<< HEAD
=======
    // Set opening batters and bowler
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (openingBatters && openingBatters.length === 2) {
      const striker = openingBatters[0];
      const nonStriker = openingBatters[1];

<<<<<<< HEAD
      const strikerId = typeof striker === 'string' ? striker : striker.playerId;
      const strikerName = typeof striker === 'string' ? striker : (striker.displayName || striker.playerId);

      const nonStrikerId = typeof nonStriker === 'string' ? nonStriker : nonStriker.playerId;
      const nonStrikerName = typeof nonStriker === 'string' ? nonStriker : (nonStriker.displayName || nonStriker.playerId);
=======
      // Extract playerId and displayName, handling both object and string formats
      // Handle case where striker might be a string (legacy) or object { playerId, displayName }
      let strikerId, strikerName, nonStrikerId, nonStrikerName;

      if (typeof striker === 'string') {
        strikerId = striker;
        strikerName = striker;
      } else {
        strikerId = striker.playerId;
        strikerName = striker.displayName || striker.playerId;
      }

      if (typeof nonStriker === 'string') {
        nonStrikerId = nonStriker;
        nonStrikerName = nonStriker;
      } else {
        nonStrikerId = nonStriker.playerId;
        nonStrikerName = nonStriker.displayName || nonStriker.playerId;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

      match.innings1.activeStrikerId = strikerId;
      match.innings1.activeNonStrikerId = nonStrikerId;

<<<<<<< HEAD
=======
      // Add batters to innings
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      match.innings1.batters = [
        { playerId: strikerId, displayName: strikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: nonStrikerId, displayName: nonStrikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
<<<<<<< HEAD
      const bowlerPlayerId = typeof bowler === 'string' ? bowler : bowler.playerId;
      const bowlerDisplayName = typeof bowler === 'string' ? bowler : (bowler.displayName || bowler.playerId);
=======
      let bowlerPlayerId, bowlerDisplayName;

      if (typeof bowler === 'string') {
        bowlerPlayerId = bowler;
        bowlerDisplayName = bowler;
      } else {
        bowlerPlayerId = bowler.playerId;
        bowlerDisplayName = bowler.displayName || bowler.playerId;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

      match.innings1.activeBowlerId = bowlerPlayerId;
      match.innings1.bowlers = [
        { playerId: bowlerPlayerId, displayName: bowlerDisplayName, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

    match.status = 'SETUP';
    match.innings1.status = 'NOT_STARTED';

    await match.save();

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start
 * Start match (transition to LIVE)
 */
router.post('/:matchId/start', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'SETUP') {
      return res.status(400).json({ error: 'Match must be in SETUP state to start' });
    }

    if (!match.innings1.activeStrikerId || !match.innings1.activeBowlerId) {
      return res.status(400).json({ error: 'Opening batters and bowler must be set' });
    }

    match.status = 'LIVE';
    match.innings1.status = 'IN_PROGRESS';

    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/deliveries
 * Record a delivery
 */
router.post('/:matchId/deliveries', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

<<<<<<< HEAD
=======
    // Allow scoring in LIVE or SUPER_OVER state
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (match.status !== 'LIVE' && match.status !== 'SUPER_OVER') {
      return res.status(400).json({ error: 'Match is not in a scorable state' });
    }

    const deliveryData = req.body;
    const idempotencyKey = deliveryData.idempotencyKey || generateIdempotencyKey();

<<<<<<< HEAD
=======
    // Check for duplicate idempotency key
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const existingDelivery = await DeliveryEvent.findOne({ idempotencyKey });
    if (existingDelivery) {
      return res.status(409).json({ error: 'Delivery with this idempotency key already exists' });
    }

<<<<<<< HEAD
    const currentInnings = getActiveInnings(match);
    const inningsNumber = match.currentInnings;
    let maxWickets = 2;
    let oversLimit = 6;

    if (match.status !== 'SUPER_OVER') {
=======
    // Determine current innings object based on match status and currentInnings
    let currentInnings;
    let inningsNumber;
    let maxWickets = 2; // Super Over has 2 wickets per team by default
    let oversLimit = 6; // Super Over is 6 balls (1 over)

    if (match.status === 'SUPER_OVER') {
      // For Super Over, use the superOvers array (currentInnings is 1-indexed)
      const soIndex = match.currentInnings - 1;
      if (match.superOvers && match.superOvers.length > soIndex) {
        currentInnings = match.superOvers[soIndex];
      } else if (match.currentInnings === 1 && match.superOver1) {
        // Backward compatibility
        currentInnings = match.superOver1;
      } else if (match.currentInnings === 2 && match.superOver2) {
        // Backward compatibility
        currentInnings = match.superOver2;
      }
      inningsNumber = match.currentInnings;
      // Super Over: 1 over (6 balls), 2 wickets
      oversLimit = 6;
      maxWickets = 2;
    } else {
      // Regular match innings
      currentInnings = match.currentInnings === 1 ? match.innings1 : match.innings2;
      inningsNumber = match.currentInnings;
      // Regular innings: use match.oversPerInnings and team size
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      oversLimit = match.oversPerInnings > 0 ? match.oversPerInnings * 6 : Infinity;
      const battingTeamSize = match.currentInnings === 1
        ? (match.team1?.players?.length || 11)
        : (match.team2?.players?.length || 11);
      maxWickets = battingTeamSize - 1;
    }

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

<<<<<<< HEAD
    // Always use authoritative server state for striker/non-striker/bowler
    // so stale client-side rotation state cannot overwrite the active batter on ball 1 of a new over
    const strikerId = currentInnings.activeStrikerId;
    const nonStrikerId = currentInnings.activeNonStrikerId;
    const bowlerId = currentInnings.activeBowlerId;
=======
    // Require all three player IDs
    const strikerId = deliveryData.strikerId || currentInnings.activeStrikerId;
    const nonStrikerId = deliveryData.nonStrikerId || currentInnings.activeNonStrikerId;
    const bowlerId = deliveryData.bowlerId || currentInnings.activeBowlerId;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

    if (!strikerId || !nonStrikerId || !bowlerId) {
      return res.status(400).json({
        error: 'strikerId, nonStrikerId and bowlerId are required. Call /setup first.',
      });
    }

    const inningsSequence = (await DeliveryEvent.countDocuments({
      matchId: match._id,
      inningsNumber,
    })) + 1;

<<<<<<< HEAD
    const isLegalDelivery = scoringEngine.isLegalDelivery(deliveryData);

=======
    const isLegalDelivery = deliveryData.isLegalDelivery !== undefined
      ? deliveryData.isLegalDelivery
      : !['wide', 'noBall'].includes(deliveryData.extraType);

    // Create and save delivery event
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const deliveryEvent = new DeliveryEvent({
      matchId: match._id,
      inningsNumber,
      sequence: inningsSequence,
      strikerId,
      nonStrikerId,
      bowlerId,
      runsOffBat: deliveryData.runsOffBat || 0,
      extraType: deliveryData.extraType || null,
      extraRuns: deliveryData.extraRuns || 0,
      isWicket: deliveryData.isWicket || false,
      wicket: deliveryData.wicket || null,
      isLegalDelivery,
      idempotencyKey,
    });

    await deliveryEvent.save();

<<<<<<< HEAD
=======
    // Apply to innings state - use oversPerInnings for regular match, 1 for Super Over (6 balls)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const oversForScoring = match.status === 'SUPER_OVER' ? 1 : match.oversPerInnings;
    scoringEngine.applyDelivery(currentInnings, deliveryEvent, oversForScoring);

    // ── Innings completion checks ───────────────────────────────────────────
    let inningsJustCompleted = false;

<<<<<<< HEAD
=======
    // 1. Overs exhausted (for Super Over: 6 balls; for regular: match.oversPerInnings)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (oversLimit !== Infinity && currentInnings.legalBalls >= oversLimit) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
    }

<<<<<<< HEAD
=======
    // 2. All wickets lost (2 for Super Over, team_size - 1 for regular)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (currentInnings.wickets >= maxWickets) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
    }

<<<<<<< HEAD
    if (match.status === 'SUPER_OVER' && match.currentInnings === 2 && currentInnings.target != null && currentInnings.total >= currentInnings.target) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
=======
    // 3. Target reached (Super Over 2 or regular innings 2)
    if (match.status === 'SUPER_OVER' && match.currentInnings === 2 && currentInnings.target != null && currentInnings.total >= currentInnings.target) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
      // Winner determined in Super Over 2
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      match.status = 'COMPLETED';
      const winnerTeam = match.superOver2?.battingTeamName || match.innings2?.battingTeamName || match.team2?.teamName;
      const wktsRemaining = maxWickets - (match.superOver2?.wickets || 0);
      match.result = {
        winner: winnerTeam,
        resultText: `${winnerTeam} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''} in Super Over`,
        margin: wktsRemaining,
        marginType: 'wickets',
      };
    } else if (match.status === 'LIVE' && match.currentInnings === 2 && currentInnings.target != null && currentInnings.total >= currentInnings.target) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
<<<<<<< HEAD
=======
      // Auto-complete match when target is chased
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      match.status = 'COMPLETED';
      if (!match.result.winner) {
        const wktsRemaining = maxWickets - (match.innings2.wickets || 0);
        match.result = {
          winner: match.innings2.battingTeamName || match.team2.teamName,
          resultText: `${match.innings2.battingTeamName || match.team2.teamName} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''}`,
          margin: wktsRemaining,
          marginType: 'wickets',
        };
      }
    }

    if (match.status === 'SUPER_OVER') {
<<<<<<< HEAD
=======
      // Handle Super Over completions
      // Find the current Super Over index (0-based)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      const soIndex = match.currentInnings - 1;
      const currentSO = match.superOvers && match.superOvers.length > soIndex
        ? match.superOvers[soIndex]
        : (match.currentInnings === 1 ? match.superOver1 : match.superOver2);

      if (match.currentInnings === 1 && inningsJustCompleted) {
<<<<<<< HEAD
        const nextSO = match.superOvers && match.superOvers.length > 1
=======
        // Super Over 1 (first innings of this Super Over) completed
        // Check if there's a Super Over 2 already, or create placeholder
        let nextSO = match.superOvers && match.superOvers.length > 1
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
          ? match.superOvers[1]
          : match.superOver2;

        if (nextSO) {
          match.currentInnings = 2;
          nextSO.target = currentSO.total + 1;
          nextSO.status = 'IN_PROGRESS';
          match.status = 'SUPER_OVER';
        }
      } else if (match.currentInnings > 1 && inningsJustCompleted && match.status !== 'COMPLETED') {
<<<<<<< HEAD
=======
        // Second innings of current Super Over completed without chasing target
        // Check for tie or winner
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
        const firstSO = match.superOvers && match.superOvers.length > 0
          ? match.superOvers[0]
          : match.superOver1;
        const secondSO = match.superOvers && match.superOvers.length > 1
          ? match.superOvers[1]
          : match.superOver2;

        const margin = (firstSO?.total || 0) - (secondSO?.total || 0);

        if (margin === 0) {
<<<<<<< HEAD
=======
          // Super Over tied - offer another Super Over
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
          match.status = 'TIED';
          match.result = {
            winner: null,
            resultText: 'Super Over Tied! Another Super Over needed.',
            margin: 0,
            marginType: null,
          };
        } else {
<<<<<<< HEAD
=======
          // Winner in Super Over
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
          match.status = 'COMPLETED';
          const winnerTeam = margin > 0
            ? (firstSO?.battingTeamName || match.innings2?.battingTeamName || match.team2?.teamName)
            : (secondSO?.battingTeamName || match.innings1?.battingTeamName || match.team1?.teamName);
          match.result = {
            winner: winnerTeam,
            resultText: `${winnerTeam} won by ${Math.abs(margin)} run${Math.abs(margin) !== 1 ? 's' : ''} in Super Over`,
            margin: Math.abs(margin),
            marginType: 'runs',
          };
        }
      }
    } else if (match.status === 'LIVE') {
<<<<<<< HEAD
      if (match.currentInnings === 1 && inningsJustCompleted && match.status === 'LIVE') {
        match.status = 'INNINGS_BREAK';
        match.innings2.target = match.innings1.total + 1;
      }

=======
      // Handle regular match completions
      // 4. First innings completed - transition to INNINGS_BREAK (not auto-start innings 2)
      if (match.currentInnings === 1 && inningsJustCompleted && match.status === 'LIVE') {
        match.status = 'INNINGS_BREAK';
        // Set target for second innings
        match.innings2.target = match.innings1.total + 1;
      }

      // 5. Second innings completed without chasing target - check for tie or match over
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      if (match.currentInnings === 2 && inningsJustCompleted && match.status !== 'COMPLETED') {
        const margin = match.innings1.total - (match.innings2.total || 0);

        if (margin === 0) {
<<<<<<< HEAD
=======
          // Match is TIED - offer super over
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
          match.status = 'TIED';
          match.result = {
            winner: null,
            resultText: 'Match Tied!',
            margin: 0,
<<<<<<< HEAD
            marginType: null,
          };
        } else {
=======
            marginType: null, // No margin type for a tie
          };
        } else {
          // Team that batted first wins
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
          match.status = 'COMPLETED';
          match.result = {
            winner: match.innings1.battingTeamName || match.team1.teamName,
            resultText: `${match.innings1.battingTeamName || match.team1.teamName} won by ${margin} run${margin !== 1 ? 's' : ''}`,
            margin,
            marginType: 'runs',
          };
        }
      }
    }

<<<<<<< HEAD
    if (match.status === 'SUPER_OVER') {
=======
    // Mark the correct innings as modified
    if (match.status === 'SUPER_OVER') {
      // Mark both superOvers array and individual fields for backward compatibility
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json({ match: match.toPublicJSON(), deliveryEvent });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'Duplicate delivery' });
    }
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/undo
 * Undo last delivery — deletes it then replays the rest to rebuild innings state
 */
router.post('/:matchId/undo', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

<<<<<<< HEAD
=======
    // Allow undo in LIVE or SUPER_OVER state
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (match.status !== 'LIVE' && match.status !== 'SUPER_OVER') {
      return res.status(400).json({ error: 'Match is not in a scorable state' });
    }

<<<<<<< HEAD
    const currentInnings = getActiveInnings(match);
    const inningsNumber = match.currentInnings;
    let oversLimit = 6;
    let maxWickets = 2;

    if (match.status !== 'SUPER_OVER') {
=======
    // Determine current innings object based on match status
    let currentInnings;
    let inningsNumber;
    let oversLimit;
    let maxWickets;

    if (match.status === 'SUPER_OVER') {
      // For Super Over, use the superOvers array (currentInnings is 1-indexed)
      const soIndex = match.currentInnings - 1;
      if (match.superOvers && match.superOvers.length > soIndex) {
        currentInnings = match.superOvers[soIndex];
      } else if (match.currentInnings === 1 && match.superOver1) {
        // Backward compatibility
        currentInnings = match.superOver1;
      } else if (match.currentInnings === 2 && match.superOver2) {
        // Backward compatibility
        currentInnings = match.superOver2;
      }
      inningsNumber = match.currentInnings;
      oversLimit = 6;
      maxWickets = 2;
    } else {
      currentInnings = match.currentInnings === 1 ? match.innings1 : match.innings2;
      inningsNumber = match.currentInnings;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      oversLimit = match.oversPerInnings > 0 ? match.oversPerInnings * 6 : Infinity;
      const battingTeamSize = match.currentInnings === 1
        ? (match.team1?.players?.length || 11)
        : (match.team2?.players?.length || 11);
      maxWickets = battingTeamSize - 1;
    }

<<<<<<< HEAD
    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

=======
    // Find most-recent delivery (for active innings)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const lastDelivery = await DeliveryEvent.findOne({
      matchId: match._id,
      inningsNumber,
    }).sort({ sequence: -1 });

    if (!lastDelivery) {
      return res.status(400).json({ error: 'No deliveries to undo' });
    }

<<<<<<< HEAD
    await DeliveryEvent.deleteOne({ _id: lastDelivery._id });

    // Pass currentInnings explicitly so Super Over undos also recalculate accurately
    await scoringEngine.recalculateInnings(match, inningsNumber, currentInnings);

=======
    // Delete it
    await DeliveryEvent.deleteOne({ _id: lastDelivery._id });

    // Recalculate innings state from scratch
    await scoringEngine.recalculateInnings(match, inningsNumber);

    // If the innings was marked COMPLETED after recalc, reopen it if appropriate
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (currentInnings.status === 'COMPLETED') {
      const oversNotDone = oversLimit === Infinity || currentInnings.legalBalls < oversLimit;
      const wicketsNotOut = currentInnings.wickets < maxWickets;
      const targetNotReached = (match.status === 'LIVE' && match.currentInnings === 1) ||
        (match.status === 'LIVE' && match.currentInnings === 2 && (!currentInnings.target || currentInnings.total < currentInnings.target)) ||
        (match.status === 'SUPER_OVER' && match.currentInnings === 2 && (!currentInnings.target || currentInnings.total < currentInnings.target));
      if (oversNotDone && wicketsNotOut && targetNotReached) {
        currentInnings.status = 'IN_PROGRESS';
      }
    }

<<<<<<< HEAD
    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
=======
    // Mark the correct innings as modified
    if (match.status === 'SUPER_OVER') {
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json({ message: 'Delivery undone', match: match.toPublicJSON() });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/select-batter
 * Select new batter after wicket
 */
router.post('/:matchId/select-batter', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { playerId, displayName } = req.body;
<<<<<<< HEAD
    const currentInnings = getActiveInnings(match);
=======

    // Determine current innings based on match status
    let currentInnings;
    if (match.status === 'SUPER_OVER') {
      const soIndex = match.currentInnings - 1;
      if (match.superOvers && match.superOvers.length > soIndex) {
        currentInnings = match.superOvers[soIndex];
      } else if (match.currentInnings === 1 && match.superOver1) {
        currentInnings = match.superOver1;
      } else if (match.currentInnings === 2 && match.superOver2) {
        currentInnings = match.superOver2;
      }
    } else {
      currentInnings = match.currentInnings === 1 ? match.innings1 : match.innings2;
    }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

<<<<<<< HEAD
=======
    // Add new batter if not already tracked
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const existing = currentInnings.batters.find(b => b.playerId === playerId);
    if (!existing) {
      currentInnings.batters.push({
        playerId,
        displayName: displayName || playerId,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        isOut: false,
      });
    }

<<<<<<< HEAD
    // Fill whichever crease slot was vacated by the wicket (the slot that is null)
    // If both are filled (shouldn't happen after wicket), prefer non-striker
    if (!currentInnings.activeStrikerId) {
      currentInnings.activeStrikerId = playerId;
    } else if (!currentInnings.activeNonStrikerId) {
      currentInnings.activeNonStrikerId = playerId;
    } else {
      // Both filled - fallback to non-striker (should not happen if wicket logic is correct)
      currentInnings.activeNonStrikerId = playerId;
    }
    currentInnings.needNewBatter = false;

=======
    currentInnings.activeStrikerId = playerId;
    currentInnings.needNewBatter = false;

    // Mark the correct innings as modified
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/change-bowler
 * Change bowler (required at start of every new over)
 */
router.post('/:matchId/change-bowler', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { playerId, displayName } = req.body;
<<<<<<< HEAD
    const currentInnings = getActiveInnings(match);

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

    currentInnings.activeBowlerId = playerId;

=======
    const currentInnings = match.currentInnings === 1 ? match.innings1 : match.innings2;

    currentInnings.activeBowlerId = playerId;

    // Add bowler if not already tracked
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const bowlerExists = currentInnings.bowlers.some(b => b.playerId === playerId);
    if (!bowlerExists) {
      currentInnings.bowlers.push({
        playerId,
        displayName: displayName || playerId,
        legalBallsBowled: 0,
        oversBowled: '0',
        maidens: 0,
        runsConceded: 0,
        wickets: 0,
        widesBowled: 0,
        noBallsBowled: 0,
      });
    }

    currentInnings.needNewBowler = false;

<<<<<<< HEAD
    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
=======
    match.markModified('innings1');
    match.markModified('innings2');
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start-innings
 * Start innings 2 (chase)
 */
router.post('/:matchId/start-innings', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

<<<<<<< HEAD
=======
    // Allow starting innings 2 if innings 1 is completed OR match is in INNINGS_BREAK
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (match.innings1.status !== 'COMPLETED' && match.status !== 'INNINGS_BREAK') {
      return res.status(400).json({ error: 'Innings 1 must be completed first' });
    }

    const { openingBatters, bowler } = req.body;

<<<<<<< HEAD
=======
    // FIX: Determine batting and bowling teams correctly for second innings
    // The team that batted first in innings1 now bowls, and vice versa
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const firstInningsBattingTeam = match.innings1.battingTeamName;
    const isTeam1BattingFirst = firstInningsBattingTeam === match.team1?.teamName;

    const battingTeam = isTeam1BattingFirst ? match.team2 : match.team1;
    const bowlingTeam = isTeam1BattingFirst ? match.team1 : match.team2;

    match.currentInnings = 2;
    match.status = 'LIVE';
    match.innings2.battingTeamId = battingTeam.teamId;
    match.innings2.bowlingTeamId = bowlingTeam.teamId;
    match.innings2.battingTeamName = battingTeam.teamName;
    match.innings2.bowlingTeamName = bowlingTeam.teamName;
<<<<<<< HEAD
    match.innings2.target = match.innings1.total + 1;
=======
    match.innings2.target = match.innings1.total + 1; // target = score + 1 to win
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    match.innings2.status = 'IN_PROGRESS';

    if (openingBatters && openingBatters.length === 2) {
      const s0 = openingBatters[0];
      const s1 = openingBatters[1];

<<<<<<< HEAD
      const strikerId = typeof s0 === 'string' ? s0 : s0.playerId;
      const strikerName = typeof s0 === 'string' ? s0 : (s0.displayName || s0.playerId);

      const nonStrikerId = typeof s1 === 'string' ? s1 : s1.playerId;
      const nonStrikerName = typeof s1 === 'string' ? s1 : (s1.displayName || s1.playerId);
=======
      let strikerId, strikerName, nonStrikerId, nonStrikerName;

      if (typeof s0 === 'string') {
        strikerId = s0;
        strikerName = s0;
      } else {
        strikerId = s0.playerId;
        strikerName = s0.displayName || s0.playerId;
      }

      if (typeof s1 === 'string') {
        nonStrikerId = s1;
        nonStrikerName = s1;
      } else {
        nonStrikerId = s1.playerId;
        nonStrikerName = s1.displayName || s1.playerId;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

      match.innings2.activeStrikerId = strikerId;
      match.innings2.activeNonStrikerId = nonStrikerId;
      match.innings2.batters = [
        { playerId: strikerId, displayName: strikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: nonStrikerId, displayName: nonStrikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
<<<<<<< HEAD
      const bowlerPlayerId = typeof bowler === 'string' ? bowler : bowler.playerId;
      const bowlerDisplayName = typeof bowler === 'string' ? bowler : (bowler.displayName || bowler.playerId);
=======
      let bowlerPlayerId, bowlerDisplayName;

      if (typeof bowler === 'string') {
        bowlerPlayerId = bowler;
        bowlerDisplayName = bowler;
      } else {
        bowlerPlayerId = bowler.playerId;
        bowlerDisplayName = bowler.displayName || bowler.playerId;
      }
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272

      match.innings2.activeBowlerId = bowlerPlayerId;
      match.innings2.bowlers = [
        { playerId: bowlerPlayerId, displayName: bowlerDisplayName, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

    match.markModified('innings2');
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start-super-over
 * Start super over for tied match (supports multiple Super Overs)
 */
router.post('/:matchId/start-super-over', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'TIED') {
      return res.status(400).json({ error: 'Match must be tied to start super over' });
    }

    const { openingBatters, bowler, battingTeam, bowlingTeam } = req.body;

<<<<<<< HEAD
=======
    // Initialize super overs array if not exists
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!match.superOvers) {
      match.superOvers = [];
    }

    const superOverNumber = match.superOvers.length + 1;
    const isFirstSuperOver = superOverNumber === 1;

<<<<<<< HEAD
=======
    // Determine batting/bowling teams
    // For first Super Over: team that batted second in main match bats first
    // For subsequent Super Overs: alternate (team that bowled first in previous SO bats first)
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    let soBattingTeam, soBowlingTeam;
    if (isFirstSuperOver) {
      soBattingTeam = battingTeam || match.innings2?.battingTeamName;
      soBowlingTeam = bowlingTeam || match.innings1?.battingTeamName;
    } else {
<<<<<<< HEAD
=======
      // Alternate: previous Super Over's bowling team bats first
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
      const prevSO = match.superOvers[match.superOvers.length - 1];
      soBattingTeam = battingTeam || prevSO?.bowlingTeamName;
      soBowlingTeam = bowlingTeam || prevSO?.battingTeamName;
    }

<<<<<<< HEAD
    match.hasSuperOver = true;
    match.status = 'SUPER_OVER';
    match.currentInnings = 1;

=======
    // Initialize super over innings
    match.hasSuperOver = true;
    match.status = 'SUPER_OVER';
    match.currentInnings = 1; // Reset to 1 for super over tracking

    // Create new Super Over innings
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    const newSuperOver = {
      battingTeamName: soBattingTeam,
      bowlingTeamName: soBowlingTeam,
      total: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
      status: 'IN_PROGRESS',
      batters: [],
      bowlers: [],
      lastBallSummary: [],
    };

    if (openingBatters && openingBatters.length === 2) {
      const s0 = openingBatters[0];
      const s1 = openingBatters[1];

      newSuperOver.activeStrikerId = s0.playerId;
      newSuperOver.activeNonStrikerId = s1.playerId;
      newSuperOver.batters = [
        { playerId: s0.playerId, displayName: s0.displayName || s0.playerId, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: s1.playerId, displayName: s1.displayName || s1.playerId, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
      newSuperOver.activeBowlerId = bowler.playerId;
      newSuperOver.bowlers = [
        { playerId: bowler.playerId, displayName: bowler.displayName || bowler.playerId, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

<<<<<<< HEAD
    match.superOvers.push(newSuperOver);

=======
    // Add to superOvers array
    match.superOvers.push(newSuperOver);

    // Also maintain backward compatibility with superOver1/superOver2 for existing code
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (isFirstSuperOver) {
      match.superOver1 = newSuperOver;
      match.superOver2 = {
        battingTeamName: soBowlingTeam,
        bowlingTeamName: soBattingTeam,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        lastBallSummary: [],
        target: null,
      };
    }

    match.markModified('superOvers');
    if (isFirstSuperOver) {
      match.markModified('superOver1');
      match.markModified('superOver2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/complete
 * Complete match manually
 */
router.post('/:matchId/complete', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

<<<<<<< HEAD
=======
    // Verify scorer token
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    match.status = 'COMPLETED';

<<<<<<< HEAD
=======
    // Set result if not already set
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
    if (!match.result.winner) {
      const team1Score = match.innings1.total;
      const team2Score = match.innings2.total || 0;
      const target = match.innings2.target || team1Score + 1;

      if (team2Score >= target) {
        const wktsRemaining = 10 - (match.innings2.wickets || 0);
        match.result = {
          winner: match.innings2.battingTeamName || match.team2.teamName,
          resultText: `${match.innings2.battingTeamName || match.team2.teamName} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''}`,
          margin: wktsRemaining,
          marginType: 'wickets',
        };
      } else {
        const margin = team1Score - team2Score;
        match.result = {
          winner: match.innings1.battingTeamName || match.team1.teamName,
          resultText: `${match.innings1.battingTeamName || match.team1.teamName} won by ${margin} run${margin !== 1 ? 's' : ''}`,
          margin,
          marginType: 'runs',
        };
      }
    }

    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches/:matchId/scorecard
 * Get detailed scorecard
 */
router.get('/:matchId/scorecard', readLimiter, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

<<<<<<< HEAD
module.exports = router;
=======
module.exports = router;
>>>>>>> c6514f76092a2df33411637dcfbd16334813e272
