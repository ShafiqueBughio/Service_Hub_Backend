/** @format */

const { prisma } = require("@configs/prisma");
const UserServiceHelpers = require("@api/v1/helpers/user_service_helper");
const IdentityVerificationHelper = require("@api/v1/helpers/identity_verification_helper");
const {
  formatCreateProfileResponse,
} = require("@api/v1/helpers/format_profile_response");
const TokenService = require("@api/v1/services/token");
const Responses = require("@constants/responses");
const send_email = require("@configs/email");
const Notifications = require("@api/v1/services/notifications");


const responses = new Responses();
const helper = new UserServiceHelpers();
const identity_verification_helper = new IdentityVerificationHelper();
const token_service = new TokenService(process.env.JWT_SECRET_KEY);
const notifications = new Notifications("servicelink-auth");

class UserService {
  #calculate_age = (dateOfBirth) => {
    const dob = new Date(dateOfBirth);
    if (isNaN(dob)) {
      throw new Error("Invalid date of birth");
    }

    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    const dayDiff = today.getDate() - dob.getDate();
    if (monthDiff < 0 || (monthDiff === 0 && dayDiff < 0)) {
      age--;
    }

    return age;
  };

  //Register User
  register_user = async ({ identifier, password, user_type, fcm_token }) => {
    const identifier_type = helper.validate_identifier(identifier);

    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    // If user already exists, reject registration
    if (already_user) {
      if (!already_user.is_email_verified) {
        throw responses.bad_request_response(
          `Account Not Verified, Please Verify account first.`,
          null, "ACCOUNT_NOT_VERIFIED"
        );
      }
      throw responses.bad_request_response(
        `An account with this ${identifier_type} already exists. Please login instead.`
      );
    }

    // Generate OTP first (before saving to DB)
    const otp = String(helper.generate_random_numeric_code({ length: 6 }));
    const _exp = new Date(new Date().getTime() + 60 * 1000).toISOString(); // 30 seconds expiry


    // Hash password
    const hashed_password = await helper.hash_password({
      password,
      identifier,
    });

    // Store email lowercase
    const value = typeof identifier === "string" ? identifier.trim() : identifier;
    const normalized_identifier = identifier_type === "email" ? value.toLowerCase() : value;

    // Create user in DB 
    const data = {
      user_type,
      user_secrets: {
        create: {
          otp,
          otp_expiration: _exp,
          password: hashed_password,
        },
      },
      [identifier_type]: normalized_identifier,
    };

    const user = await prisma.users.create({
      data,
    });

    // Send OTP email
    if (identifier_type === "email") {
      try {
        await send_email({
          from: `Service Hub <${process.env.GMAIL_ACCOUNT_EMAIL}>`,
          to: normalized_identifier,
          subject: "Your OTP Code - Service Hub",
          html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #333;">Verify Your Account</h2>
            <p style="color: #555;">
              Use the OTP below to verify your account. It expires in <strong>60 seconds</strong>.
            </p>

            <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; color: #4F46E5; text-align: center; padding: 16px 0;">
              ${otp}
            </div>

            <p style="color: #999; font-size: 12px;">
              If you did not request this, please ignore this email.
            </p>
          </div>
        `,
        });
      } catch (emailError) {
        // rollback user if email fails
        await prisma.users.delete({
          where: { id: user.id },
        });

        throw emailError;
      }
    }

    return {
      user
    };

  };

  //Login User – allow login after register even if OTP not verified yet
  login_user = async ({ identifier, password, fcm_token, user_type }) => {
    const identifier_type = helper.validate_identifier(identifier);
    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    if (!already_user) {
      throw responses.bad_request_response(
        `This email is not associated with any user`
      );
    }

    // Check user_type matches the registered account type
    if (already_user.user_type !== user_type) {
      throw responses.bad_request_response(
        `Invalid credentials or account type.`
      );
    }

    if (!already_user?.is_email_verified) {
      throw responses.bad_request_response(
        `Account Not Verified, Please Verify account first.`,
        null, "ACCOUNT_NOT_VERIFIED"
      );
    }

    //matching password from bcrypt
    const match = await helper.match_password({
      password,
      identifier,
      hashed_password: already_user.user_secrets.password,
    });

    if (!match) {
      throw responses.bad_request_response(
        `Either email or password is incorrect`
      );
    }

    const { access_token, refresh_token } = await helper.create_user_session({
      user: already_user,
      fcm_token,
    });


    // Send login notification via FCM
    notifications.notification_handler({
      title: "New Login",
      message: "You have successfully logged in to Service Link.",
      recipient_id: already_user.id,
      save_to_db: false,
    });

    // Same user data as get profile (user_details, contractor_profile, etc.)
    const { db_user } = await this.get_user_profile({ id: already_user.id });

    return {
      access_token,
      refresh_token,
      user: db_user,
    };
  };

  //Verify OTP
  verify_otp = async ({ identifier, otp, fcm_token }) => {
    // Find user by email or phone
    const identifier_type = helper.validate_identifier(identifier);
    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    if (!already_user) {
      throw responses.not_found_response("User not found.");
    }

    // Already verified check
    const is_already_verified = already_user[`is_${identifier_type}_verified`];
    if (is_already_verified) {
      throw responses.bad_request_response("Account is already verified. Please login.");
    }

    // Check OTP expiry
    const is_expired =
      new Date(already_user.user_secrets.otp_expiration).getTime() <
      new Date().getTime();

    if (is_expired) {
      throw responses.bad_request_response("OTP has expired. Please request a new one.");
    }

    // Match OTP
    if (String(already_user.user_secrets.otp) !== String(otp)) {
      throw responses.bad_request_response("Invalid OTP. Please try again.");
    }

    // Mark verified + clear OTP and expiry
    await prisma.users.update({
      where: { id: already_user.id },
      data: { [`is_${identifier_type}_verified`]: true },
    });
    await helper.update_user_secret({
      otp: null,
      _exp: null,
      id: already_user.user_secrets.id,
    });

    // Generate tokens
    const { access_token, refresh_token } = await helper.create_user_session({
      user: already_user,
      fcm_token,
    });

    // Send welcome notification via FCM
    notifications.notification_handler({
      title: "Account Verified",
      message: "Your account has been verified successfully. Welcome to Service Link!",
      recipient_id: already_user.id,
      save_to_db: false, // auth notification — no need to save in DB
    });

    return {
      access_token,
      refresh_token
    };
  };

  //Forget Password
  forget_password = async ({ identifier }) => {
    const identifier_type = helper.validate_identifier(identifier);

    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });
    if (!already_user) {
      throw responses.not_found_response(
        "This email is not associated with any user."
      );
    }

    // Step 1: Clear expired OTP and expiry from DB first
    await helper.update_user_secret({
      otp: null,
      _exp: null,
      id: already_user.user_secrets.id,
    });

    // Step 2: Generate fresh OTP and new expiry
    const otp = String(helper.generate_random_numeric_code({ length: 6 }));
    const _exp = new Date(new Date().getTime() + 60 * 1000).toISOString();

    // Step 3: Save new OTP and expiry in DB
    await helper.update_user_secret({
      otp,
      _exp,
      id: already_user.user_secrets.id,
    });
    // Send OTP email
    if (identifier_type === "email") {
      try {
        await send_email({
          from: `Service Hub <${process.env.GMAIL_ACCOUNT_EMAIL}>`,
          to: already_user.email,
          subject: "Password Reset OTP - Service Hub",
          html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #333;">Reset Your Password</h2>
            <p style="color: #555;">
              Use the OTP below to reset your password. It expires in <strong>60 seconds</strong>.
            </p>

            <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; color: #4F46E5; text-align: center; padding: 16px 0;">
              ${otp}
            </div>

            <p style="color: #999; font-size: 12px;">
              If you did not request this, please ignore this email.
            </p>
          </div>
        `,
        });
      } catch (emailError) {
        throw emailError;
      }
    }

    return {
      email: already_user.email,
    };
  };

  // Verify OTP for forgot-password flow.
  // Returns a short-lived reset_token (15 min) — NOT a login session.
  // Frontend uses this reset_token as Bearer in the reset_password request only.
  verify_forget_password_otp = async ({ identifier, otp }) => {
    const identifier_type = helper.validate_identifier(identifier);
    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    if (!already_user) {
      throw responses.not_found_response("User not found.");
    }

    const is_verified = already_user[`is_${identifier_type}_verified`];
    if (!is_verified) {
      throw responses.bad_request_response(
        "Account is not verified. Please complete registration first."
      );
    }

    if (!already_user.user_secrets?.otp) {
      throw responses.bad_request_response(
        "No OTP found. Please request a password reset OTP first."
      );
    }

    const is_expired =
      new Date(already_user.user_secrets.otp_expiration).getTime() <
      new Date().getTime();

    if (is_expired) {
      throw responses.bad_request_response(
        "OTP has expired. Please request a new one."
      );
    }

    if (String(already_user.user_secrets.otp) !== String(otp)) {
      throw responses.bad_request_response("Invalid OTP. Please try again.");
    }

    // Clear OTP from DB so it cannot be reused
    await helper.update_user_secret({
      otp: null,
      _exp: null,
      id: already_user.user_secrets.id,
    });

    // Issue a short-lived, single-purpose reset token (15 min, no session created)
    const reset_token = token_service.generate_reset_token(already_user.id);

    return { reset_token };
  };

  //Reset Password (requires access_token from verify_forget_password_otp)
  reset_password = async ({ user, password }) => {
    const already_user = await helper.get_already_user({
      find_user_obj: { id: user.id },
    });

    if (!already_user) {
      throw responses.not_found_response(
        "User not found."
      );
    }

    let identifier = already_user.email;
    if (!identifier) identifier = already_user.phone;

    // Reset password (OTP already verified in verify_forget_password_otp step)
    const hashed_password = await helper.hash_password({
      password,
      identifier,
    });

    await helper.update_user_secret({
      password: hashed_password,
      id: already_user.user_secrets.id,
    });
  };

  //Change Password
  change_password = async ({ user, password, old_password }) => {
    const already_user = await helper.get_already_user({
      find_user_obj: { id: user.id },
    });
    if (!already_user) {
      throw responses.not_found_response(
        "This email is not associated with any user."
      );
    }

    let identifier = already_user.email;
    if (!identifier) already_user.phone;

    const match = await helper.match_password({
      password: old_password,
      identifier,
      hashed_password: already_user.user_secrets.password,
    });

    //matching password
    if (!match) {
      throw responses.bad_request_response("Old password is incorrect.");
    }

    const hashed_password = await helper.hash_password({
      password,
      identifier,
    });
    await helper.update_user_secret({
      password: hashed_password,
      id: already_user.user_secrets.id,
    });

    // Send Change Password Notification
    notifications.notification_handler({
      title: "Password Changed",
      message: "Your Password has been changed successfully!",
      recipient_id: already_user.id,
      save_to_db: true,
    });
  };

  //set_password
  set_password = async ({ user, password }) => {
    const already_user = await helper.get_already_user({
      find_user_obj: { id: user.id },
    });
    if (!already_user) {
      throw responses.not_found_response(
        "This email is not associated with any user."
      );
    }

    const identifier = already_user.email || already_user.phone;

    const hashed_password = await helper.hash_password({
      password,
      identifier,
    });
    await helper.update_user_secret({
      password: hashed_password,
      id: already_user.user_secrets.id,
    });

    // Send Set Password Notification
    notifications.notification_handler({
      title: "Set Password",
      message: "Your Password has been Set successfully!",
      recipient_id: already_user.id,
      save_to_db: true,
    });
  };


  create_documents = async ({ id_front, id_back, user_id }) => {
    const user = await helper.get_already_user({
      find_user_obj: {
        id: user_id,
      },
    });

    if (user.user_documents) {
      throw responses.conflict_response("Already submitted docu");
    }

    return await prisma.user_documents.create({
      data: {
        id_back,
        id_front,
        user_id,
      },
    });
  };

  //Resend OTP
  resend_otp = async ({ identifier }) => {
    const identifier_type = helper.validate_identifier(identifier);
    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    if (!already_user) {
      throw responses.not_found_response(
        "This email is not associated with any user."
      );
    }

    // Already verified check — no need to resend if already verified
    const is_already_verified = already_user[`is_${identifier_type}_verified`];
    if (is_already_verified) {
      throw responses.bad_request_response("Account is already verified. Please login.");
    }

    // Step 1: Clear expired OTP and expiry from DB first
    await helper.update_user_secret({
      otp: null,
      _exp: null,
      id: already_user.user_secrets.id,
    });

    // Step 2: Generate fresh OTP and new expiry
    const otp = String(helper.generate_random_numeric_code({ length: 6 }));
    const _exp = new Date(new Date().getTime() + 60 * 1000).toISOString();

    // Step 3: Save new OTP and expiry in DB
    await helper.update_user_secret({
      otp,
      _exp,
      id: already_user.user_secrets.id,
    });

    // Step 4: Send new OTP via email
    if (identifier_type === "email") {
      try {
        await send_email({
          from: `Service Hub <${process.env.GMAIL_ACCOUNT_EMAIL}>`,
          to: already_user.email,
          subject: "Your OTP Code - Service Hub",
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px;">
              <h2 style="color: #333;">New OTP Requested</h2>
              <p style="color: #555;">
                Use the OTP below to verify your account. It expires in <strong>60 seconds</strong>.
              </p>
              <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; color: #4F46E5; text-align: center; padding: 16px 0;">
                ${otp}
              </div>
              <p style="color: #999; font-size: 12px;">
                If you did not request this, please ignore this email.
              </p>
            </div>
          `,
        });
      } catch (emailError) {
        console.error("Resend OTP email error:", emailError.message);
        throw responses.server_error_response("Failed to send OTP email. Please try again.");
      }
    }

    return { otp };
  };

  //resend_otp_for_forget_password
  resend_otp_for_forget_password = async ({ identifier }) => {
    const identifier_type = helper.validate_identifier(identifier);
    const already_user = await helper.get_already_user({
      identifier,
      identifier_type,
    });

    if (!already_user) {
      throw responses.not_found_response(
        "This email is not associated with any user."
      );
    }

    // Already verified check — no need to resend if already verified
    const is_already_verified = already_user[`is_${identifier_type}_verified`];
    if (!is_already_verified) {
      throw responses.bad_request_response("Account is not verified. Please verify your account first.");
    }

    // Step 1: Clear expired OTP and expiry from DB first
    await helper.update_user_secret({
      otp: null,
      _exp: null,
      id: already_user.user_secrets.id,
    });

    // Step 2: Generate fresh OTP and new expiry
    const otp = String(helper.generate_random_numeric_code({ length: 6 }));
    const _exp = new Date(new Date().getTime() + 60 * 1000).toISOString();

    // Step 3: Save new OTP and expiry in DB
    await helper.update_user_secret({
      otp,
      _exp,
      id: already_user.user_secrets.id,
    });

    // Step 4: Send new OTP via email
    if (identifier_type === "email") {
      try {
        await send_email({
          from: `Service Hub <${process.env.GMAIL_ACCOUNT_EMAIL}>`,
          to: already_user.email,
          subject: "Password Reset OTP - Service Hub",
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px;">
              <h2 style="color: #333;">Reset Your Password</h2>
              <p style="color: #555;">
                Use the OTP below to reset your password. It expires in <strong>60 seconds</strong>.
              </p>
              <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; color: #4F46E5; text-align: center; padding: 16px 0;">
                ${otp}
              </div>
              <p style="color: #999; font-size: 12px;">
                If you did not request this, please ignore this email.
              </p>
            </div>
          `,
        });
      } catch (emailError) {
        throw emailError;
      }
    }

    return { otp };
  };

  // Social Login: existing user → login | new user → auto-register (is_email_verified = true)
  social_login = async ({ token, fcm_token, user_type, social_type }) => {
    const { email, profile_picture, user_name } =
      social_type == "GOOGLE"
        ? await helper.verify_google_token({ token })
        : await helper.verify_apple_token({ token });

    if (!email) {
      throw responses.bad_request_response(
        "Email is required for social login. Please use an account with email access."
      );
    }

    const normalized_email = email.trim().toLowerCase();
    let user = await helper.get_already_user({
      find_user_obj: { email: normalized_email },
    });

    let is_new_user = false;

    if (user) {
      await prisma.users.update({
        where: { id: user.id },
        data: {
          social_account_token: token,
          is_email_verified: true,
        },
      });
    } else {
      is_new_user = true;
      const create_data = {
        user_type,
        email: normalized_email,
        is_email_verified: true,
        social_account_token: token,
        user_secrets: { create: {} },
      };

      if (profile_picture || user_name) {
        const details = {};
        if (profile_picture) details.profile_picture = profile_picture;
        if (user_name) details.first_name = user_name;
        create_data.user_details = { create: details };
      }

      user = await prisma.users.create({ data: create_data });
    }

    const { access_token, refresh_token } = await helper.create_user_session({
      user,
      fcm_token,
    });

    notifications.notification_handler({
      title: is_new_user ? "Welcome" : "New Login",
      message: is_new_user
        ? "Your account has been created successfully. Welcome to Service Link!"
        : "You have successfully logged in to Service Link.",
      recipient_id: user.id,
      save_to_db: false,
    });

    const { db_user } = await this.get_user_profile({ id: user.id });

    return {
      access_token,
      refresh_token,
      user: db_user,
    };
  };

  //Delete User
  delete_user = async ({ user }) => {
    await prisma.users.delete({
      where: {
        id: user.id,
      },
    });
  };

  //Logout User
  logout_user = async ({ refresh_token }) => {
    const user_session = await prisma.user_sessions.deleteMany({
      where: {
        refresh_token,
      },
    });
    if (!user_session.count) {
      throw responses.bad_request_response("Invalid refresh token");
    }
  };

  //Refresh Access Token
  refresh_user = async ({ refresh_token }) => {
    const access_token = helper.refresh_access_token(refresh_token);
    if (!access_token) {
      throw responses.bad_request_response("Invalid refresh token.");
    }
    return { access_token };
  };

  //Get User Profile
  // get_user_profile = async ({ id }) => {
  //   const db_user = await prisma.users.findFirst({
  //     where: {
  //       id,
  //     },
  //     include: {
  //       user_details: true,
  //       user_secrets: { select: { password: true } },
  //       identity_verification: {
  //         select: {
  //           verification_status: true,
  //           rejection_reason: true,
  //           reviewed_by: true,
  //           reviewed_at: true,
  //           created_at: true,
  //           updated_at: true,
  //         },
  //       },
  //       contractor_profile: {
  //         include: {
  //           contractor_experiences: true,
  //           contractor_documents: true,
  //           contractor_portfolios: true,
  //           contractor_services: true,
  //           contractor_service_areas: true,
  //         },
  //       },
  //     },
  //   });

  //   if (!db_user) {
  //     throw responses.not_found_response("User not Valid.");
  //   }

  //   // Derive has_password — true if a hashed password exists, false for social-only accounts
  //   const has_password = !!db_user.user_secrets?.password;

  //   // Remove user_secrets from the response (never expose password hash to client)
  //   const { user_secrets, social_account_token, ...safe_user } = db_user;

  //   return { db_user: { ...safe_user, has_password } };
  // };


get_user_profile = async ({ id }) => {
  const db_user = await prisma.users.findFirst({
    where: {
      id,
    },
    include: {
      user_details: true,
      user_secrets: {
        select: {
          password: true,
        },
      },
      identity_verification: {
        select: {
          verification_status: true,
          rejection_reason: true,
          reviewed_by: true,
          reviewed_at: true,
          created_at: true,
          updated_at: true,
        },
      },
      contractor_profile: {
        include: {
          contractor_experiences: true,
          contractor_documents: true,
          contractor_portfolios: true,
          contractor_services: true,
          contractor_service_areas: true,
        },
      },
    },
  });

  if (!db_user) {
    throw responses.not_found_response("User not Valid.");
  }

  // Derive has_password
  const has_password = !!db_user.user_secrets?.password;

  // Remove sensitive fields
  const { user_secrets, social_account_token, ...safe_user } = db_user;

  // Fetch contractor reviews
  let reviews = [];
  let avg_rating = null;

  if (db_user.user_type === "CONTRACTOR") {
    reviews = await this.get_contractor_reviews({
      contractor_id: id,
    });

    if (reviews.length > 0) {
      const total = reviews.reduce((sum, r) => sum + r.rating, 0);
      avg_rating = parseFloat((total / reviews.length).toFixed(1));
    }
  }

  return {
    db_user: {
      ...safe_user,
      has_password,
      reviews,
      avg_rating,
      total_reviews: reviews.length,
    },
  };
};


  //Edit User Profile
  edit_profile = async ({ id, data }) => {
    const db_user = await helper.get_already_user({
      find_user_obj: { id },
    });
    if (!db_user.user_details) {
      throw responses.bad_request_response("Profile not found. Please create profile first.");
    }
    await prisma.$transaction(async (tx) => {
      // Extract file key from URL if full URL is provided
      let profile_picture = data.profile_picture;
      if (profile_picture && profile_picture.includes('?')) {
        // Extract file key from presigned URL
        try {
          const url = new URL(profile_picture);
          profile_picture = url.pathname.substring(1); // Remove leading slash
        } catch (e) {
          // If URL parsing fails, try to extract path manually
          const match = profile_picture.match(/\/uploads\/[^?]+/);
          if (match) {
            profile_picture = match[0].substring(1); // Remove leading slash
          }
        }
      }

      //updating user details - only update provided fields
      const userDetailsData = {};
      if (data.first_name !== undefined) userDetailsData.first_name = data.first_name;
      if (data.last_name !== undefined) userDetailsData.last_name = data.last_name;
      if (data.address !== undefined) userDetailsData.address = data.address;
      if (data.city !== undefined) userDetailsData.city = data.city;
      if (data.state !== undefined) userDetailsData.state = data.state;
      if (data.contact_phone !== undefined) userDetailsData.contact_phone = data.contact_phone;
      if (data.gender !== undefined) userDetailsData.gender = data.gender;
      if (data.email !== undefined) userDetailsData.contact_email = data.email;
      if (data.profile_picture !== undefined) userDetailsData.profile_picture = profile_picture;



      if (Object.keys(userDetailsData).length > 0) {
        await helper.update_user_details({
          data: userDetailsData,
          id: db_user.user_details.id,
          tx,
        });
      }

      // If user is CONTRACTOR, update contractor profile
      if (db_user.user_type === "CONTRACTOR" && db_user.contractor_profile) {
        if (data.about !== undefined) {
          await tx.contractor_profile.update({
            where: { id: db_user.contractor_profile.id },
            data: { about: data.about },
          });
        }

        // Update experiences
        if (data.experiences) {
          await tx.contractor_experience.deleteMany({
            where: { contractor_profile_id: db_user.contractor_profile.id },
          });
          await tx.contractor_experience.createMany({
            data: data.experiences.map((exp) => ({
              contractor_profile_id: db_user.contractor_profile.id,
              company: exp.company,
              job_type: exp.job_type,
              designation: exp.designation,
              start_year: exp.start_year,
              end_year: exp.end_year,
            })),
          });
        }

        // Update services
        if (data.services) {
          await tx.contractor_services.deleteMany({
            where: { contractor_profile_id: db_user.contractor_profile.id },
          });
          await tx.contractor_services.createMany({
            data: data.services.map((service) => ({
              contractor_profile_id: db_user.contractor_profile.id,
              service_name: service,
            })),
          });
        }

        // Update service areas
        if (data.service_areas) {
          await tx.contractor_service_areas.deleteMany({
            where: { contractor_profile_id: db_user.contractor_profile.id },
          });
          await tx.contractor_service_areas.createMany({
            data: data.service_areas.map((area) => ({
              contractor_profile_id: db_user.contractor_profile.id,
              location: area.location,
              latitude: area.latitude,
              longitude: area.longitude,
            })),
          });
        }

        // Business license — replace existing
        if (data.business_license !== undefined) {
          await tx.contractor_documents.deleteMany({
            where: {
              contractor_profile_id: db_user.contractor_profile.id,
              document_type: "BUSINESS_LICENSE",
            },
          });
          if (data.business_license) {
            await tx.contractor_documents.create({
              data: {
                contractor_profile_id: db_user.contractor_profile.id,
                document_type: "BUSINESS_LICENSE",
                document_url: data.business_license,
              },
            });
          }
        }

        // Certifications — replace all with the new complete set
        if (data.certifications !== undefined) {
          await tx.contractor_documents.deleteMany({
            where: {
              contractor_profile_id: db_user.contractor_profile.id,
              document_type: "CERTIFICATION",
            },
          });
          if (data.certifications.length > 0) {
            await tx.contractor_documents.createMany({
              data: data.certifications.map((url) => ({
                contractor_profile_id: db_user.contractor_profile.id,
                document_type: "CERTIFICATION",
                document_url: url,
              })),
            });
          }
        }

        // Portfolio images — replace all with the new complete set
        if (data.portfolio_images !== undefined) {
          await tx.contractor_portfolio.deleteMany({
            where: { contractor_profile_id: db_user.contractor_profile.id },
          });
          if (data.portfolio_images.length > 0) {
            await tx.contractor_portfolio.createMany({
              data: data.portfolio_images.map((url) => ({
                contractor_profile_id: db_user.contractor_profile.id,
                image_url: url,
              })),
            });
          }
        }

      }

      // Identity verification — any of cnic_front / cnic_back / selfie → PENDING
      const storeMediaPath = (url) => {
        if (!url) return null;
        if (typeof url !== "string") return null;
        if (url.includes("?")) {
          try {
            const parsed = new URL(url);
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return url.split("?")[0];
          }
        }
        return url;
      };

      const cnic_front = storeMediaPath(data?.cnic_front);
      const cnic_back = storeMediaPath(data?.cnic_back);
      const selfie = storeMediaPath(data?.selfie);
      const hasIdentityUpdate = !!(cnic_front || cnic_back || selfie);

      if (hasIdentityUpdate) {
        const existing = await tx.identity_verification.findUnique({
          where: { user_id: id },
        });

        if (!existing) {
          if (!cnic_front || !cnic_back || !selfie) {
            throw responses.bad_request_response(
              "cnic_front, cnic_back and selfie are all required for first-time identity verification."
            );
          }
          await tx.identity_verification.create({
            data: {
              user_id: id,
              cnic_front_url: cnic_front,
              cnic_back_url: cnic_back,
              selfie_url: selfie,
              verification_status: "PENDING",
            },
          });
        } else {
          await tx.identity_verification.update({
            where: { user_id: id },
            data: {
              ...(cnic_front ? { cnic_front_url: cnic_front } : {}),
              ...(cnic_back ? { cnic_back_url: cnic_back } : {}),
              ...(selfie ? { selfie_url: selfie } : {}),
              verification_status: "PENDING",
              rejection_reason: null,
              reviewed_by: null,
              reviewed_at: null,
            },
          });
        }
      }
    });
  };

  //Update Profile Picture
  update_profile_picture = async ({ id, data }) => {
    const db_user = await helper.get_already_user({
      find_user_obj: { id },
    });
    if (!db_user.user_details.id) {
      throw responses.bad_request_response("Unable to update");
    }

    await helper.update_user_details({
      data,
      id: db_user.user_details.id,
    });
  };

  mark_profile_completed = async ({ id, tx }) => {
    await helper.mark_completed_user({ id, tx });
  };

  //Create User Profile
  create_profile = async ({ user, data }) => {
    if (user.is_completed) {
      throw responses.bad_request_response("Profile already created.");
    }

    const storeMediaPath = (url) => {
      if (!url) return null;
      if (typeof url !== "string") return null;
      if (url.includes("?")) {
        try {
          const parsed = new URL(url);
          return `${parsed.origin}${parsed.pathname}`;
        } catch {
          return url.split("?")[0];
        }
      }
      return url;
    };

    const profile_picture = storeMediaPath(data.profile_picture);
    const business_license = storeMediaPath(data.business_license);
    const certifications = (data.certifications || [])
      .map(storeMediaPath)
      .filter(Boolean);
    const portfolio_images = (data.portfolio_images || [])
      .map(storeMediaPath)
      .filter(Boolean);
    const services = (data.services || []).filter(
      (service) => service && String(service).trim()
    );
    const experiences = (data.experiences || []).filter(
      (exp) => exp?.company || exp?.designation || exp?.job_type
    );
    const service_areas = (data.service_areas || []).filter(
      (area) => area?.location
    );


    const cnic_front = storeMediaPath(data?.cnic_front);
    const cnic_back = storeMediaPath(data?.cnic_back);
    const selfie = storeMediaPath(data?.selfie);

    if (!cnic_front || !cnic_back || !selfie) {
      throw responses.bad_request_response(
        "cnic_front, cnic_back and selfie are required."
      );
    }

    await prisma.$transaction(async (tx) => {
      const userDetailsData = {
        first_name: data.first_name,
        last_name: data.last_name,
        city: data.city,
        state: data.state,
        gender: data.gender,
        address: data.address,
        contact_phone: data.contact_phone,
        contact_email: data.contact_email,
        profile_picture,
        user_id: user.id,
      };

      await helper.create_user_details({
        data: userDetailsData,
        tx,
      });

      // Identity docs — always PENDING until admin verifies (admin flow later)
      await tx.identity_verification.create({
        data: {
          user_id: user.id,
          cnic_front_url: cnic_front,
          cnic_back_url: cnic_back,
          selfie_url: selfie,
          //for now set status REJECTED for testing purpose
          verification_status: "REJECTED",
          // reviewed_at:"Monday"
        },
      });

      if (user.user_type === "CONTRACTOR") {
        const documentsToCreate = [
          ...(business_license
            ? [
              {
                document_type: "BUSINESS_LICENSE",
                document_url: business_license,
              },
            ]
            : []),
          ...certifications.map((cert) => ({
            document_type: "CERTIFICATION",
            document_url: cert,
          })),
        ];

        const contractorProfileData = {
          about: data.about || null,
          user_id: user.id,
          ...(experiences.length
            ? {
              contractor_experiences: {
                create: experiences.map((exp) => ({
                  company: exp.company || null,
                  job_type: exp.job_type || null,
                  designation: exp.designation || null,
                  start_year: exp.start_year || null,
                  end_year: exp.end_year || null,
                })),
              },
            }
            : {}),
          ...(documentsToCreate.length
            ? { contractor_documents: { create: documentsToCreate } }
            : {}),
          ...(portfolio_images.length
            ? {
              contractor_portfolios: {
                create: portfolio_images.map((img) => ({
                  image_url: img,
                })),
              },
            }
            : {}),
          ...(services.length
            ? {
              contractor_services: {
                create: services.map((service) => ({
                  service_name: String(service).trim(),
                })),
              },
            }
            : {}),
          ...(service_areas.length
            ? {
              contractor_service_areas: {
                create: service_areas.map((area) => ({
                  location: area.location,
                  latitude: area.latitude || null,
                  longitude: area.longitude || null,
                })),
              },
            }
            : {}),
        };

        await tx.contractor_profile.create({
          data: contractorProfileData,
        });
      }

      await this.mark_profile_completed({ id: user.id, tx });
    });

    const updated_user = await helper.get_already_user({
      find_user_obj: { id: user.id },
    });
    await helper.create_user_session({
      user: updated_user,
      fcm_token: data.fcm_token || null,
    });

    const { db_user } = await this.get_user_profile({ id: user.id });

    notifications.notification_handler({
      title: "Profile Created",
      message: "Your profile has been set up successfully. You're all set!",
      recipient_id: user.id,
      save_to_db: false,
    });

    return formatCreateProfileResponse(db_user);
  };

  //Get All Users
  get_all_user = async () => {
    const users = await prisma.users.findMany({
      include: {
        user_details: true,
      },
      where: {
        user_type: {
          not: "ADMIN",
        },
      },
    });
    return { users };
  };

  get_about = async ({ user, refresh_token }) => {
    console.log(user, refresh_token, " user, refresh_token");
    let query = `
    
    SELECT 
    
    u.id as user_id,
    u.email ,
    us.mute_notification as push_notification,
    ud.first_name,
    ud.last_name,
    ud.date_of_birth,
    ud.location,
    ud.latitude,
    ud.longitude,
    ud.contact_phone,
    ud.city,
    ud.state,
    ud.profile_picture,
    CAST(TIMESTAMPDIFF(YEAR, ud.date_of_birth, CURDATE()) AS FLOAT) AS age

    from users AS u
    JOIN user_details AS ud ON ud.user_id = u.id  
    JOIN user_sessions AS us ON us.user_id = u.id 
    WHERE 
    u.id = ?
    AND 
    us.refresh_token = ?
    `;

    const params = [user.id, refresh_token];

    return await prisma.$queryRawUnsafe(query, ...params);
  };

  get_referral = async ({ user_id }) => {
    const data = await prisma.referal_code.findFirst({
      where: {
        user_id,
      },
      select: {
        code: true,
      },
    });

    return { referral_code: data.code };
  };

  change_fcm = async ({ refresh_token, fcm_token }) => {
    return await prisma.user_sessions.updateMany({
      where: {
        refresh_token,
      },
      data: {
        fcm_token,
      },
    });
  };
  //create identity verification
  create_verification = async ({ user, data }) => {
    // Check whether verification already exists
    const existing = await prisma.identity_verification.findUnique({
      where: {
        user_id: user.id,
      },
      select: {
        id: true,
        verification_status: true,
      },
    });

    if (existing) {
      const status = existing.verification_status;

      if (status === "REJECTED") {
        throw responses.conflict_response(
          "Your verification was rejected. Please use the resubmission flow."
        );
      }
      //for pending,verified
      throw responses.conflict_response(
        `Identity verification already exists with status: ${status}.`
      );
    }

  // Prepare documents using the helper
  const {
    documents,
    missing_fields,
  } =
    identity_verification_helper.prepare_verification_documents(data);

  if (missing_fields.length>0) {
    console.log(missing_fields,"Missing")
    throw responses.bad_request_response(
      "cnic_front, cnic_back and selfie are required."
    );
  }

  // Create verification record
  const verification = await prisma.identity_verification.create({
    data: {
      user_id: user.id,
      ...documents,
      verification_status: "PENDING",
      rejection_reason: null,
      reviewed_by: null,
      reviewed_at: null,
    },
    select: {
      id: true,
      verification_status: true,
      rejection_reason: true,
      reviewed_by: true,
      reviewed_at: true,
      created_at: true,
      updated_at: true,
    },
  });

    return {
      data: verification,
    };
  }

  //get identity verification details
  get_identity_verification = async ({ id }) => {
    const verification = await prisma.identity_verification.findUnique({
      where: { user_id: id },
      select: {
        id: true,
        verification_status: true,
        rejection_reason: true,
        cnic_front_url: true,
        cnic_back_url: true,
        selfie_url: true,
         reviewed_by: true,
        reviewed_at: true,
      },
    });


    if (!verification) {
      throw responses.not_found_response("Identity verification record not found")
    }

    if (verification.verification_status !== "REJECTED") {
       throw responses.forbidden_response("Documents can only be retrieved for rejected verification")
    }

    // Sensitive storage URLs ko directly expose nahi karna.
    // Frontend ko sirf protected document endpoint references milenge.
    return {
      data: verification,
    }
  }

  //update identity verification details
  update_identity_verification = async ({ user, data }) => {
     // 1. Check whether the user's verification exists
  const existing = await prisma.identity_verification.findUnique({
    where: {
      user_id: user.id,
    },
    select: {
      id: true,
      verification_status: true,
    },
  });

  if (!existing) {
    throw responses.not_found_response(
      "Identity verification record not found. Please use the initial submission flow."
    );
  }

  // 2. Only rejected verification can be resubmitted
  if (existing.verification_status !== "REJECTED") {
    throw responses.conflict_response(
      `Identity verification cannot be resubmitted with status: ${existing.verification_status}.`
    );
  }

  // 3. Normalize and validate the submitted documents
  const {
    documents,
    missing_fields,
  } =
    identity_verification_helper.prepare_verification_documents(data);

  if (missing_fields.length > 0) {
    throw responses.bad_request_response(
      "CNIC front, CNIC back and selfie are all required for resubmission."
    );
  }

  // 4. Atomically update only if the status is still REJECTED
  // This prevents a concurrent request from changing an already
  // approved or pending verification.
  const result = await prisma.identity_verification.updateMany({
    where: {
      user_id: user.id,
      verification_status: "REJECTED",
    },
    data: {
      ...documents,
      verification_status: "PENDING",
      rejection_reason: null,
      reviewed_by: null,
      reviewed_at: null,
    },
  });

  // Status may have changed after the initial lookup
  if (result.count === 0) {
    throw responses.conflict_response(
      "Verification status has changed. Please refresh and try again."
    );
  }

  // 5. Return safe verification details (not the sensitive document URLs)
  const verification = await prisma.identity_verification.findUnique({
    where: {
      user_id: user.id,
    },
    select: {
      id: true,
      verification_status: true,
      rejection_reason: true,
      reviewed_by: true,
      reviewed_at: true,
      created_at: true,
      updated_at: true,
    },
  });

  return {
    data: verification,
  };
  }

  // Get all reviews received by a contractor with reviewer details
  get_contractor_reviews = async ({ contractor_id }) => {
    return await prisma.review.findMany({
      where: { contractor_id },
      orderBy: { created_at: "desc" },
      include: {
        reviewer: {
          select: {
            id: true,
            user_details: {
              select: {
                first_name: true,
                last_name: true,
                profile_picture: true,
              },
            },
          },
        },
        job: {
          select: { id: true, title: true },
        },
      },
    });
  };
}

module.exports = UserService;