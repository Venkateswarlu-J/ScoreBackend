const crypto = require('crypto');
const env = require('../config/env');

/**
 * Generate an HMAC-SHA256 admin token with 24-hour expiry
 * @param {string} username - Admin username
 * @returns {object} - Token and expiry date
 */
function generateAdminToken(username) {
  const payload = `${username}:${Date.now()}`;
  const token = crypto
    .createHmac('sha256', env.ADMIN_SECRET)
    .update(payload)
    .digest('hex');

  const expiry = Date.now() + 24 * 60 * 60 * 1000; // 24 hours

  return {
    token: `${payload}:${token}`,
    expiry: new Date(expiry)
  };
}

/**
 * Verify an admin token
 * @param {string} token - Token to verify
 * @returns {object|null} - Decoded payload if valid, null otherwise
 */
function verifyAdminToken(token) {
  try {
    const parts = token.split(':');
    if (parts.length !== 3) return null; // username:timestamp:signature

    const [username, timestamp, signature] = parts;
    const expiry = parseInt(timestamp) + 24 * 60 * 60 * 1000;

    // Check if token is expired
    if (Date.now() > expiry) return null;

    // Verify signature
    const payload = `${username}:${timestamp}`;
    const expectedSignature = crypto
      .createHmac('sha256', env.ADMIN_SECRET)
      .update(payload)
      .digest('hex');

    if (signature !== expectedSignature) return null;

    return { username, expiry };
  } catch {
    return null;
  }
}

/**
 * Admin authentication middleware
 * Verifies the x-admin-token header for a valid admin token
 */
function adminAuth(req, res, next) {
  // Use dedicated x-admin-token header to avoid conflicts with scorer tokens
  const token = req.headers['x-admin-token'];

  if (!token) {
    return res.status(401).json({ error: 'Admin token required' });
  }

  const decoded = verifyAdminToken(token);

  if (!decoded) {
    return res.status(401).json({ error: 'Invalid or expired admin token' });
  }

  req.adminUser = decoded.username;
  next();
}

module.exports = {
  generateAdminToken,
  verifyAdminToken,
  adminAuth
};