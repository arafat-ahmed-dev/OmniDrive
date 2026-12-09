"use server";

import { createAdminClient, createSessionClient } from "@/lib/appwrite";
import { appwriteConfig } from "@/lib/appwrite/config";
import { Query, Models, ID } from "node-appwrite";
import { parseStringify } from "@/lib/utils";
import { cookies } from "next/headers";
import { avatarPlaceholderUrl } from "@/constants";
import { redirect } from "next/navigation";
import { z } from "zod";

const emailSchema = z.string().trim().email().min(5).max(80);
const fullNameSchema = z
  .string()
  .trim()
  .min(3)
  .max(40)
  .regex(/^[a-zA-Z\s]+$/);

const updateUserSchema = z.object({
  fullName: fullNameSchema.optional(),
  avatar: z
    .string()
    .trim()
    .url()
    .refine((val) => val.startsWith("https://"), {
      message: "Avatar URL must use HTTPS",
    })
    .optional(),
  location: z.string().trim().max(100).optional(),
  city: z.string().trim().max(100).optional(),
  phoneNumber: z.coerce.number().int().positive().optional(),
  sex: z.enum(["male", "female"]).optional(),
});

const getUserByEmail = async ({
  email,
}: {
  email: string;
}): Promise<Models.Document | null> => {
  try {
    const { databases } = await createAdminClient();
    const result = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.usersCollectionId,
      [Query.equal("email", email)],
    );

    if (result.total > 1) {
      console.warn(
        `Multiple users found with email ${email}. Returning the first one.`,
      );
    }

    return result.total > 0 ? result.documents[0] : null;
  } catch (error) {
    console.error("Error fetching user by email:", error);
    return null;
  }
};

const handleError = (error: unknown, message: string) => {
  console.error(message, error instanceof Error ? error.message : error);
  throw error;
};

export const sendEmailOTP = async (email: string) => {
  const validEmail = emailSchema.parse(email);
  const { account } = await createAdminClient();
  try {
    const session = await account.createEmailToken(ID.unique(), validEmail);
    return session.userId;
  } catch (e) {
    handleError(e, "Error creating email token");
    return null; // Return null to indicate failure. Handle the error in the createAccount function
  }
};

export const createAccount = async ({
  fullName,
  email,
}: {
  fullName: string;
  email: string;
}) => {
  const validFullName = fullNameSchema.parse(fullName);
  const validEmail = emailSchema.parse(email);

  const existingUser = await getUserByEmail({ email: validEmail });
  if (existingUser) {
    return parseStringify({
      accountId: null,
      error: "Unable to create account with this email.",
    });
  }

  const accountId = await sendEmailOTP(validEmail);
  if (!accountId) throw new Error("Failed to send an OTP");

  const { databases } = await createAdminClient();

  await databases.createDocument(
    appwriteConfig.databaseId,
    appwriteConfig.usersCollectionId,
    ID.unique(),
    {
      fullName: validFullName,
      email: validEmail,
      avatar: avatarPlaceholderUrl,
      accountId,
    },
  );

  return parseStringify({ accountId });
};

export const verifySecret = async ({
  accountId,
  password,
}: {
  accountId: string;
  password: string;
}) => {
  try {
    const validAccountId = z.string().trim().min(1).max(64).parse(accountId);
    const validPassword = z.string().trim().min(6).max(16).parse(password);

    const { account } = await createAdminClient();
    const session = await account.createSession(validAccountId, validPassword);
    (await cookies()).set("appwrite-session", session.secret, {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: true,
    });

    return parseStringify(session.$id);
  } catch (e) {
    handleError(e, "Failed to verify OTP");
  }
};
// fetch the current user
export const getCurrentUser = async () => {
  try {
    const { databases, account } = await createSessionClient();
    if (!account || !databases) return null;
    const result = await account.get();

    const user = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.usersCollectionId,
      [Query.equal("accountId", result.$id)],
    );

    if (user.total <= 0) return null;

    return parseStringify(user.documents[0]);
  } catch (error) {
    console.log(error);
  }
};
export const signOutUser = async () => {
  const { account } = await createSessionClient();

  try {
    await account.deleteSession("current");
    (await cookies()).delete("appwrite-session");
  } catch (error) {
    handleError(error, "Failed to sign out user");
  } finally {
    redirect("/sign-in");
  }
};

export const signInUser = async ({ email }: { email: string }) => {
  try {
    const validEmail = emailSchema.parse(email);
    const existingUser = await getUserByEmail({ email: validEmail });
    // User exists, send OTP
    if (existingUser) {
      await sendEmailOTP(validEmail);
      return parseStringify({ accountId: existingUser.accountId });
    }

    return parseStringify({ accountId: null, error: "Invalid credentials" });
  } catch (error) {
    handleError(error, "Failed to sign in user");
  }
};

export const updateUserDocument = async ({
  fullName,
  avatar,
  location,
  city,
  phoneNumber,
  sex,
}: {
  accountId?: string;
  fullName?: string;
  avatar?: string;
  location?: string;
  city?: string;
  phoneNumber?: number;
  sex?: "male" | "female";
}) => {
  try {
    const { account, databases } = await createSessionClient();
    const currentAccount = await account.get();

    const parsed = updateUserSchema.parse({
      fullName: fullName || undefined,
      avatar: avatar || undefined,
      location: location || undefined,
      city: city || undefined,
      phoneNumber: phoneNumber || undefined,
      sex: sex || undefined,
    });

    const user = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.usersCollectionId,
      [Query.equal("accountId", currentAccount.$id)],
    );

    if (user.total <= 0) {
      throw new Error("User not found");
    }

    const userId = user.documents[0].$id;

    // Create data object for update. Only include fields that are being updated.
    const data: z.infer<typeof updateUserSchema> = {};

    if (parsed.fullName !== undefined) {
      data.fullName = parsed.fullName;
    }
    if (parsed.avatar !== undefined) {
      data.avatar = parsed.avatar;
    }
    if (parsed.location !== undefined) {
      data.location = parsed.location;
    }
    if (parsed.city !== undefined) {
      data.city = parsed.city;
    }
    if (parsed.phoneNumber !== undefined) {
      data.phoneNumber = parsed.phoneNumber;
    }
    if (parsed.sex !== undefined) {
      data.sex = parsed.sex;
    }

    // Update the document
    const updatedUser = await databases.updateDocument(
      appwriteConfig.databaseId,
      appwriteConfig.usersCollectionId,
      userId,
      data,
    );

    return parseStringify(updatedUser);
  } catch (error) {
    console.error("Error updating user:", error instanceof Error ? error.message : error);
    throw error;
  }
};
