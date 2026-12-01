const express = require('express');
const router = express.Router();
const env = require('../config/env');
const Match = require('../models/Match');
const DeliveryEvent = require('../models/DeliveryEvent');
const { generateAdminToken, adminAuth } = require('../middleware/adminAuth');

/**
 * @route   POST /api/admin/login
 * @desc    Authenticate admin user
 * @access  Public
 */
router.post('/login', (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    if (username !== env.ADMIN_USERNAME || password !== env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const { token, expiry } = generateAdminToken(username);

    res.json({
      token,
      username,
      expiry: expiry.toISOString()
    });
  } catch (error) {
    console.error('Admin login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @route   DELETE /api/admin/matches/:matchId
 * @desc    Delete a match and all associated delivery events
 * @access  Admin only
 */
router.delete('/matches/:matchId', adminAuth, async (req, res) => {
  try {
    const { matchId } = req.params;

    if (!matchId) {
      return res.status(400).json({ error: 'Match ID required' });
    }

    // Find match by publicId
    const match = await Match.findOne({ publicId: matchId });

    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    // Delete all delivery events associated with this match
    await DeliveryEvent.deleteMany({ matchId: match._id });

    // Delete the match document
    await Match.findByIdAndDelete(match._id);

    // Emit socket event for match deletion
    const io = req.app.get('io');
    if (io) {
      io.emit('matchDeleted', { publicId: matchId });
    }

    res.status(200).json({
      message: 'Match deleted successfully',
      matchId
    });
  } catch (error) {
    console.error('Error deleting match:', error);
    res.status(500).json({ error: 'Failed to delete match' });
  }
});

module.exports = router;