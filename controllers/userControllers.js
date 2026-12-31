import jwt from "jsonwebtoken";
import { User } from "../models/User.js";
import generateToken from "../utils/generateToken.js";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { StatusCodes } from 'http-status-codes';
import { BadRequestError, ConflictError, UnauthenticatedError, UnauthorizedError } from "../errors/index.js";
import { shapeUserResponse } from "../dto/user.dto.js";
import Session from "../models/Session.js";
import { Subscription } from "../models/Subscription.js";
import { RecentlyPlayed } from "../models/RecentlyPlayed.js";
import { EmailService } from "../modules/email-services/email.service.js";

import { sendWelcomeNotification, } from "../modules/notification-service/notification.service.js";
import redis, { setCached, getCached } from "../utils/redisClient.js";
import { Song } from "../models/song.model.js";
import { eventDispatcher, EVENT_TYPES } from "../modules/analytics/index.js";




// ===================================================================
// @desc    Request Registration OTP
// @route   POST /api/users/register
// @access  Public
// ===================================================================
export const registerUser = async (req, res) => {
  const { name, email, password, dob } = req.body;

  //  email = email.toLowerCase();
  // :1️⃣ Check for existing user
  const existingUser = await User.findOne({ email }).lean();
  if (existingUser) {
    throw new BadRequestError("User already exists");
  }

  // :2️⃣ Generate 6-digit OTP
  const otp = crypto.randomInt(100000, 999999).toString();

  // :3️⃣ Store in Redis with 10-minute TTL (600 seconds)
  const redisKey = `registration_otp:${email}`;
  await setCached(redisKey, { name, email, password, dob, otp }, 600);

  // :4️⃣ Send Email with OTP via Background Job
  await EmailService.sendRegistrationOtp({
    name,
    email,
    otp
  });


  console.log("\n\n========================================\n");
  console.log("OTP for registration: ", otp);
  console.log("\n========================================\n\n");

  // 📊 Non-blocking analytics: SIGNUP_STARTED
  const anonId = req.headers["x-anonymous-id"] || `anon_${crypto.createHash("sha256").update(email).digest("hex").slice(0, 16)}`;
  eventDispatcher.publish({
    eventName: EVENT_TYPES.SIGNUP_STARTED,
    anonymousId: anonId,
    sessionId: req.headers["x-session-id"] || null,
    properties: {
      email,
      name,
    },
  });

  res.status(StatusCodes.OK).json({
    message: "Verification OTP sent to your email",
  });
};

// ===================================================================
// @desc    Verify Registration OTP and Create User
// @route   POST /api/users/verify-registration
// @access  Public
// ===================================================================
export const verifyRegistration = async (req, res) => {
  const { email, otp } = req.body;

  const redisKey = `registration_otp:${email}`;
  const cachedData = await getCached(redisKey);

  if (!cachedData) {
    throw new BadRequestError("OTP expired or not found. Please request a new one.");
  }

  if (cachedData.otp !== otp) {
    throw new BadRequestError("Invalid OTP.");
  }

  // :1️⃣ Hash password
  const hashedPassword = await bcrypt.hash(cachedData.password, 10);

  // :2️⃣ Create new user
  const user = await User.create({
    name: cachedData.name,
    email: cachedData.email,
    dob: cachedData.dob,
    password: hashedPassword,
  });

  // :3️⃣ Generate JWT
  const rawToken = generateToken(user, res);
  const hashedToken = await bcrypt.hash(rawToken, 10);

  // :4️⃣ Shape user response
  const shapedUser = shapeUserResponse(user.toObject());

  // sending registration email.
  await EmailService.sendUserWelcome({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  })

  // notification - for prod.
  await sendWelcomeNotification({
    userId: user.id,
    name: user.name,
  });

  // :5️⃣ Clear the OTP from Redis
  await redis.del(redisKey);

  // 📊 Non-blocking analytics: SIGNUP_COMPLETED
  eventDispatcher.publish({
    eventName: EVENT_TYPES.SIGNUP_COMPLETED,
    userId: user._id,
    properties: {
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });

  // :6️⃣ Return shaped user + token
  res.status(StatusCodes.CREATED).json({
    user: shapedUser,
    token: rawToken,
    message: "User registered successfully",
  });
};


// ===================================================================
// @desc    Authenticate user & get token
// @route   POST /api/users/login
// @access  Public
// ===================================================================
export const loginUser = async (req, res) => {
  const { email, password } = req.body;
  // :magnifying_glass: Find user with only required fields
  const user = await User.findOne({ email }).select("+password +role");
  // Dummy hash (mitigates timing attacks when user not found)
  const dummyHash =
    "$2b$10$C.wq7D6vZT0eJZK3x7zCfuM8CyqOajwX4gO8hUO9gZ.2B0uB1dYx6";
  const passwordToCompare = user ? user.password : dummyHash;
  const isMatch = await bcrypt.compare(password, passwordToCompare);
  if (!user || !isMatch) {
    throw new UnauthorizedError("Invalid email or password"); // unified error
  }
  // :broom: Remove expired sessions first
  // await Session.deleteMany({
  //   userId: user._id,
  //   expiresAt: { $lt: new Date() },
  // });
  // :lock: Enforce max 2 active sessions
  const activeSessions = await Session.countDocuments({ userId: user._id });
  // if (activeSessions >= 50) {
  //   throw new BadRequestError("Maximum 2 active logins allowed");
  // }
  // :white_tick: Generate JWT
  const rawToken = generateToken(user, res);
  // :white_tick: Hash token before saving
  const hashedToken = await bcrypt.hash(rawToken, 10);

  // sending temporary email for testing, will remove.
  // await EmailService.sendUserWelcome({
  //   id: user.id,
  //   name: user.name,
  //   email: user.email,
  //   role: user.role,
  // })

  // ===================================================
  // 🎉 Trigger Artist Approved Email (AFTER COMMIT)
  // ===================================================

  // console.log("👉 👉 👉 👉 ")
  // console.log("USER USER RISE ISER ipAddress: ", user.name)
  // console.log("USER USER RISE ISER ipAddress: ", "testing")
  // try {
  //   await EmailService.sendArtistApproved({
  //     userId: user._id,
  //     userEmail: user.email,
  //     userName: user.name,
  //     artistName: "TESTER ARTIST",
  //   });

  //   console.log("📨 Artist approval email job queued");
  // } catch (emailErr) {
  //   // ❗ Email must never break business flow
  //   console.error("⚠️ Failed to queue artist approval email:", emailErr);
  // }

  // :white_tick: Save session
  // await Session.create({
  //   userId: user._id,
  //   token: hashedToken,
  //   expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 7), // 7d expiry
  //   userAgent: req.headers["user-agent"],
  //   ip: req.headers["x-forwarded-for"] || req.ip,
  // });
  // :jigsaw: Shape user response (remove sensitive fields)
  // 
  // 2️⃣ Fetch active and trialing subscriptions
  const subscriptions = await Subscription.find({
    userId: user._id,
    status: { $in: ["active", "trialing"] },
    validUntil: { $gt: new Date() },
  })
    .select("artistId")
    .lean();

  // 3️⃣ Extract artist IDs
  const subscribedArtistIds = subscriptions.map(
    (sub) => sub.artistId
  );

  await User.updateOne(
    { _id: user._id },
    { $set: { lastLoginAt: new Date() } }
  );

  // notification - testing for local
  // await sendWelcomeNotification({
  //   userId: user._id,
  //   name: user.name,
  // });

  // 4️⃣ Shape response
  const userResponse = {
    _id: user._id,
    name: user.name,
    email: user.email,
    profileImage: user.profileImage || "",
    authType: user.authType || "email",
    role: user.role || "user",

    purchasedSongs: user.purchasedSongs || [],
    purchasedAlbums: user.purchasedAlbums || [],
    likedsong: user.likedsong || [],
    preferredGenres: user.preferredGenres || [],

    subscribedArtists: subscribedArtistIds, // ✅ NEW

    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };

  // 📊 Non-blocking analytics: LOGIN_COMPLETED
  eventDispatcher.publish({
    eventName: EVENT_TYPES.LOGIN_COMPLETED,
    userId: user._id,
    properties: {
      email: user.email,
      role: user.role,
      authType: user.authType || "email",
    },
  });

  // :outbox_tray: Send back token + shaped user
  res.status(StatusCodes.OK).json({
    user: userResponse,
    token: rawToken,
    message: "User logged in successfully",
  });
};


// ===================================================================
// @desc    Get current user's profile
// @route   GET /api/users/me
// @access  Private
// ===================================================================
export const myProfile = async (req, res) => {
  if (!req.user || !req.user._id) {
    throw new UnauthorizedError("User authentication failed");
  }

  // 1️⃣ Fetch user
  const user = await User.findById(req.user._id)
    .select("-password")
    .lean();

  if (!user) {
    throw new NotFoundError("User not found");
  }

  // 2️⃣ Fetch active and trialing subscriptions
  const subscriptions = await Subscription.find({
    userId: user._id,
    status: { $in: ["active", "trialing"] },
    validUntil: { $gt: new Date() },
  })
    .select("artistId")
    .lean();

  // 3️⃣ Extract artist IDs
  const subscribedArtistIds = subscriptions.map(
    (sub) => sub.artistId
  );

  // 4️⃣ Shape response
  const userResponse = {
    _id: user._id,
    name: user.name,
    email: user.email,
    profileImage: user.profileImage || "",
    authType: user.authType || "email",
    role: user.role || "user",
    roles: user.roles || [user.role || "user"],

    purchasedSongs: user.purchasedSongs || [],
    purchasedAlbums: user.purchasedAlbums || [],
    likedsong: user.likedsong || [],
    preferredGenres: user.preferredGenres || [],

    subscribedArtists: subscribedArtistIds, // ✅ NEW

    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };

  res.status(StatusCodes.OK).json({
    ...userResponse,
    user: userResponse,
  });
};


// ===================================================================
// @desc    Logout user by clearing auth token cookie
// @route   GET /api/users/logout
// @access  Private
// ===================================================================
export const logoutUser = async (req, res) => {
  try {
    // :key: Extract token from cookie or Authorization header
    const rawToken =
      req.cookies.token || req.headers.authorization?.split(" ")[1];
    if (!rawToken) {
      throw new BadRequestError("No token provided");
    }
    // :broom: Clean up expired sessions
    // await Session.deleteMany({ expiresAt: { $lt: new Date() } });
    // :magnifying_glass: Find all sessions for this user
    // const sessions = await Session.find({ userId: req.user._id });
    // let sessionToDelete = null;
    // for (const session of sessions) {
    //   const isMatch = await bcrypt.compare(rawToken, session.token); // compare against hashed token
    //   if (isMatch) {
    //     sessionToDelete = session._id;
    //     break;
    //   }
    // }
    // if (!sessionToDelete) {
    //   throw new BadRequestError("Session not found or already logged out");
    // }
    // // :x: Delete only this session
    // await Session.findByIdAndDelete(sessionToDelete);
    // :broom: Clear cookie if used
    res.cookie("token", "", {
      maxAge: 0,
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
    });
    res.status(StatusCodes.OK).json({
      message: "Logged out successfully",
    });
  } catch (err) {
    throw new BadRequestError(err.message || "Logout failed");
  }
};


// ===================================================================
// @desc    Toggle like/unlike for a song
// @route   POST /api/songs/:id/like
// @access  Private
// ===================================================================
export const likeSong = async (req, res) => {

  const user = await User.findById(req.user._id);
  if (!user) {
    throw new NotFoundError("User not found");
  }
  const songId = req.params.id;
  const isAlreadyLiked = user.likedsong.some(id => id.equals(songId));
  if (isAlreadyLiked) {
    user.likedsong = user.likedsong.filter(id => !id.equals(songId));
    await user.save();

    // Non-blocking dispatch to analytics pipeline
    Song.findById(songId).select("artist").lean().then(song => {
      eventDispatcher.publish({
        eventName: EVENT_TYPES.SONG_UNLIKED,
        userId: req.user._id,
        songId,
        artistId: song?.artist,
      });
    }).catch(() => {});

    return res.status(StatusCodes.OK).json({
      message: "Song removed from liked songs",
      liked: false,
    });
  }
  user.likedsong.unshift(songId);
  await user.save();

  // Non-blocking dispatch to analytics pipeline
  Song.findById(songId).select("artist").lean().then(song => {
    eventDispatcher.publish({
      eventName: EVENT_TYPES.SONG_LIKED,
      userId: req.user._id,
      songId,
      artistId: song?.artist,
    });
  }).catch(() => {});

  return res.status(StatusCodes.OK).json({
    message: "Song added to liked songs",
    liked: true,
  });
};


// ===================================================================
// @desc    Update user's preferred genres
// @route   PUT /api/users/preferences/genres
// @access  Private
// ===================================================================
export const updatePreferredGenres = async (req, res) => {
  const { genres } = req.body;
  // Validate input type
  if (!Array.isArray(genres)) {
    throw new BadRequestError("Genres must be an array");
  }
  const user = await User.findById(req.user._id);
  if (!user) {
    throw new NotFoundError("User not found");
  }
  // Normalize genres (trim and lowercase)
  user.preferredGenres = genres.map((genre) => genre.trim().toLowerCase());
  await user.save();
  res.status(StatusCodes.OK).json({
    message: "Preferred genres updated",
    preferredGenres: user.preferredGenres,
  });
};

// ===================================================================
// @desc    Send password reset link to user email
// @route   POST /api/auth/forgot-password
// @access  Public
// ===================================================================
export const forgotPassword = async (req, res) => {
  const { email } = req.body;

  const user = await User.findOne({ email });
  if (!user) {
    throw new NotFoundError("User not found");
  }

  // Generate secure reset token
  const resetToken = crypto.randomBytes(20).toString("hex");
  user.resetPasswordToken = crypto.createHash("sha256").update(resetToken).digest("hex");
  user.resetPasswordExpire = Date.now() + 15 * 60 * 1000; // 15 minutes

  await user.save({ validateBeforeSave: false });

  // const resetURL = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;
  // const message = `You requested a password reset. Click the link to reset your password:\n\n${resetURL}\n\nIf you did not request this, you can safely ignore this email.`;

  // await sendMail(user.email, "Reset Your Password", message);
  await EmailService.sendPasswordReset({
    userId: user._id,
    userEmail: user.email,
    resetToken: resetToken,
  });

  res.status(StatusCodes.OK).json({
    message: "Reset link sent to your email",
  });
};


// ===================================================================
// @desc    Reset user password using a valid token
// @route   PUT /api/auth/reset-password/:token
// @access  Public
// ===================================================================
export const resetPassword = async (req, res) => {
  const { token } = req.params;
  const { password } = req.body;
  // Hash the token to compare with DB
  const resetPasswordToken = crypto.createHash("sha256").update(token).digest("hex");
  const user = await User.findOne({
    resetPasswordToken,
    resetPasswordExpire: { $gt: Date.now() },
  });
  if (!user) {
    throw new BadRequestError("Token is invalid or has expired");
  }
  // Update password and clear reset fields
  user.password = await bcrypt.hash(password, 10);
  user.resetPasswordToken = undefined;
  user.resetPasswordExpire = undefined;
  await user.save();
  res.status(StatusCodes.OK).json({ message: "Password reset successful" });
};

// ===================================================================
// @desc    Handle Google OAuth callback and redirect to client
// @route   GET /api/auth/google/callback
// @access  Public (OAuth)
// ===================================================================
export const googleAuthCallback = (req, res) => {
  try {
    // :fire: NEW: Extract user and isNewUser from req.user (updated passport strategy)
    const { user, isNewUser } = req.user || {};
    if (!user) {
      return res.redirect(`${process.env.CLIENT_URL}/login?error=google_auth_failed`);
    }
    // :fire: NEW: Use same generateToken pattern as login/register
    const token = generateToken(user, res);

    // 📊 Non-blocking analytics: SIGNUP_COMPLETED / LOGIN_COMPLETED
    if (isNewUser) {
      eventDispatcher.publish({
        eventName: EVENT_TYPES.SIGNUP_COMPLETED,
        userId: user._id,
        properties: { email: user.email, name: user.name, provider: "google" },
      });
    } else {
      eventDispatcher.publish({
        eventName: EVENT_TYPES.LOGIN_COMPLETED,
        userId: user._id,
        properties: { email: user.email, role: user.role, provider: "google" },
      });
    }

    // :fire: NEW: Redirect to frontend callback with newUser parameter
    const redirectUrl = `${process.env.CLIENT_URL}/auth/callback?newUser=${isNewUser}`;
    res.redirect(redirectUrl);
  } catch (error) {
    res.redirect(`${process.env.CLIENT_URL}/login?error=callback_failed`);
  }
};


export const getRecentlyPlayed = async (req, res) => {

  const userId = req.user._id;

  const data = await RecentlyPlayed.findOne({ userId })
    .populate("songs.songId")
    .lean();

  res.json({
    songs: data?.songs || []
  });
};


const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_CHANGE_OTP_ATTEMPTS = 5;

const timingSafeOtpEquals = (expectedOtp, providedOtp) => {
  const a = Buffer.from(String(expectedOtp || ""), "utf8");
  const b = Buffer.from(String(providedOtp || "").trim(), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

export const changeEmail = async (req, res) => {
  if (!req.user?._id) {
    throw new UnauthenticatedError("Authentication required.");
  }

  const { email, newEmail } = req.body;
  const normalizedNewEmail = typeof newEmail === "string" ? newEmail.trim().toLowerCase() : "";

  if (!normalizedNewEmail || !EMAIL_REGEX.test(normalizedNewEmail)) {
    throw new BadRequestError("Please provide a valid new email address.");
  }

  const user = await User.findById(req.user._id);
  if (!user) {
    throw new UnauthenticatedError("User not found.");
  }

  const currentEmail = String(user.email || "").trim().toLowerCase();
  if (email && String(email).trim().toLowerCase() !== currentEmail) {
    throw new BadRequestError("Provided email does not match your account email.");
  }

  if (normalizedNewEmail === currentEmail) {
    throw new BadRequestError("New email must be different from your current email.");
  }

  const existingUser = await User.findOne({
    email: normalizedNewEmail,
    _id: { $ne: user._id },
  })
    .select("_id")
    .lean();
  if (existingUser) {
    throw new ConflictError("Email is already in use by another account.");
  }

  // 1️⃣ Generate 6-digit OTP
  const otp = crypto.randomInt(100000, 1000000).toString();

  // 2️⃣ Store in Redis with 5-minute TTL (300 seconds)
  const redisKey = `email_change:${user._id}`;
  await setCached(
    redisKey,
    {
      userId: user._id.toString(),
      oldEmail: currentEmail,
      newEmail: normalizedNewEmail,
      otp,
      attempts: 0,
    },
    300
  );

  // 3️⃣ Send OTP to the user's CURRENT (old) verified email so attackers cannot intercept it on a new email
  await EmailService.sendEmailChange({
    userId: user._id,
    toEmail: user.email,
    newEmail: normalizedNewEmail,
    otp,
  });

  return res.status(StatusCodes.OK).json({
    message: "Verification OTP sent to your current email.",
  });
};

export const verifyEmailChange = async (req, res) => {
  if (!req.user?._id) {
    throw new UnauthenticatedError("Authentication required.");
  }

  const { email, otp } = req.body;
  const submittedOtp = String(otp || "").trim();
  if (!submittedOtp) {
    throw new BadRequestError("OTP is required.");
  }

  const user = await User.findById(req.user._id);
  if (!user) {
    throw new UnauthenticatedError("User not found.");
  }

  const currentEmail = String(user.email || "").trim().toLowerCase();
  if (email && String(email).trim().toLowerCase() !== currentEmail) {
    throw new BadRequestError("Provided email does not match your account email.");
  }

  const redisKey = `email_change:${user._id}`;
  const cachedData = await getCached(redisKey);

  if (!cachedData || cachedData.oldEmail !== currentEmail) {
    throw new BadRequestError("OTP expired or not found. Please request a new one.");
  }

  if (!timingSafeOtpEquals(cachedData.otp, submittedOtp)) {
    const nextAttempts = Number(cachedData.attempts || 0) + 1;
    if (nextAttempts >= MAX_EMAIL_CHANGE_OTP_ATTEMPTS) {
      await redis.del(redisKey);
      throw new BadRequestError("Too many invalid OTP attempts. Please request a new one.");
    }
    await setCached(redisKey, { ...cachedData, attempts: nextAttempts }, 300);
    throw new BadRequestError("Invalid OTP.");
  }

  const collision = await User.findOne({
    email: cachedData.newEmail,
    _id: { $ne: user._id },
  })
    .select("_id")
    .lean();
  if (collision) {
    await redis.del(redisKey);
    throw new ConflictError("Email is already in use by another account.");
  }

  // 4️⃣ Update user's email & bump roleVersion to invalidate all existing JWTs
  user.email = cachedData.newEmail;
  user.roleVersion = (user.roleVersion || 1) + 1;
  try {
    await user.save();
  } catch (err) {
    if (err?.code === 11000) {
      throw new ConflictError("Email is already in use by another account.");
    }
    throw err;
  }

  // 5️⃣ Clear the OTP from Redis
  await redis.del(redisKey);

  // 6️⃣ Logout the user (clear cookie / session)
  res.cookie("token", "", {
    maxAge: 0,
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
  });

  return res.status(StatusCodes.OK).json({
    message: "Email changed successfully. Please log in again with your new email.",
  });
};

export const changePassword = async (req, res) => {
  if (!req.user?._id) {
    throw new UnauthenticatedError("Authentication required.");
  }

  const { currentPassword, newPassword, confirmNewPassword } = req.body;

  if (!currentPassword || !newPassword) {
    throw new BadRequestError("Current password and new password are required.");
  }

  if (newPassword !== confirmNewPassword) {
    throw new BadRequestError("New passwords do not match.");
  }

  // Need to get user with password explicitly selected
  const user = await User.findById(req.user._id).select("+password");
  if (!user) {
    throw new UnauthenticatedError("User not found.");
  }

  if (!user.password) {
    throw new BadRequestError("Password login is not configured for this account.");
  }

  const isMatch = await bcrypt.compare(currentPassword, user.password);
  if (!isMatch) {
    throw new BadRequestError("Incorrect current password.");
  }

  user.password = await bcrypt.hash(newPassword, 10);
  // Bump roleVersion to invalidate all existing JWT sessions across devices
  user.roleVersion = (user.roleVersion || 1) + 1;
  await user.save();

  // Logout the user (clear cookie / session)
  res.cookie("token", "", {
    maxAge: 0,
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
  });

  return res.status(StatusCodes.OK).json({ message: "Password changed successfully. Please log in again with your new password." });
};


// ===================================================================
// @desc    Refresh user session and renew JWT cookie/token
// @route   POST /api/users/refresh-session
// @access  Public (verifies token manually)
// ===================================================================
export const refreshSession = async (req, res) => {
  const token = req.header("Authorization")?.replace("Bearer ", "") || req.cookies.token;

  if (!token) {
    throw new UnauthorizedError("No token provided");
  }

  let decodedData;
  try {
    decodedData = jwt.verify(token, process.env.jwt_secret);
  } catch (err) {
    throw new UnauthorizedError("Invalid session token");
  }

  if (!decodedData || !decodedData.id) {
    throw new BadRequestError("Invalid token payload");
  }

  const user = await User.findById(decodedData.id).select("-password");

  if (!user) {
    throw new BadRequestError("User not found");
  }

  if (decodedData.roleVersion !== user.roleVersion) {
    return res.status(StatusCodes.UNAUTHORIZED).json({
      code: "ROLE_CHANGED",
      message: "Your session is no longer valid. Please log in again.",
    });
  }

  // Issue a fresh token with current role and roleVersion
  const newToken = generateToken(user, res);

  res.status(StatusCodes.OK).json({
    success: true,
    user: shapeUserResponse(user),
    token: newToken
  });
};

