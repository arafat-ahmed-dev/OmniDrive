"use server";

import { createAdminClient, createSessionClient } from "@/lib/appwrite";
import { InputFile } from "node-appwrite/file";
import { appwriteConfig } from "@/lib/appwrite/config";
import { ID, Models, Query } from "node-appwrite";
import { constructFileUrl, getFileType, parseStringify } from "@/lib/utils";
import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/action/user.action";
import { MAX_FILE_SIZE } from "@/constants";
import { z } from "zod";

const ALLOWED_SORT_FIELDS = new Set(["$createdAt", "name", "size"]);

const sanitizeFileName = (rawName: string) => {
  const baseName = rawName.split(/[/\\]/).pop() || "";
  const cleaned = baseName.replace(/[\x00-\x1f\x7f]/g, "").replace(/\.\./g, "").trim();
  if (!cleaned || cleaned.length > 255) {
    throw new Error("Invalid file name");
  }
  return cleaned;
};

const assertAuthenticatedUser = async () => {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    throw new Error("Unauthorized");
  }
  return currentUser as Models.Document & { accountId: string; email: string };
};

const assertFileOwnership = async (
  databases: Awaited<ReturnType<typeof createAdminClient>>["databases"],
  fileId: string,
  currentUserId: string,
) => {
  if (!fileId || typeof fileId !== "string") {
    throw new Error("Invalid file ID");
  }

  const file = await databases.getDocument(
    appwriteConfig.databaseId,
    appwriteConfig.filesCollectionId,
    fileId,
  );

  const fileOwnerId =
    typeof file.owner === "string" ? file.owner : file.owner?.$id;

  if (!fileOwnerId || fileOwnerId !== currentUserId) {
    throw new Error("Forbidden: you do not have permission to modify this file");
  }

  return file;
};

const safeRevalidate = (path: string) => {
  if (typeof path === "string" && path.startsWith("/")) {
    revalidatePath(path);
  }
};

const handleError = (error: unknown, message: string) => {
  console.error(message, error instanceof Error ? error.message : error);
  throw error;
};

export const uploadFile = async ({
  file,
  path,
}: UploadFileProps) => {
  const { storage, databases } = await createAdminClient();
  try {
    const currentUser = await assertAuthenticatedUser();

    if (!file || typeof file.size !== "number" || file.size <= 0) {
      throw new Error("Invalid file");
    }
    if (file.size > MAX_FILE_SIZE) {
      throw new Error("File size exceeds maximum allowed limit");
    }

    const safeName = sanitizeFileName(file.name);
    const inputFile = InputFile.fromBuffer(file, safeName);

    const bucketFile = await storage.createFile(
      appwriteConfig.bucketId,
      ID.unique(),
      inputFile,
    );

    const fileDocument = {
      type: getFileType(bucketFile.name).type,
      name: bucketFile.name,
      url: constructFileUrl(bucketFile.$id),
      extension: getFileType(bucketFile.name).extension,
      size: bucketFile.sizeOriginal,
      owner: currentUser.$id,
      accountId: currentUser.accountId,
      users: [],
      bucketId: bucketFile.$id,
    };

    const newFile = await databases
      .createDocument(
        appwriteConfig.databaseId,
        appwriteConfig.filesCollectionId,
        ID.unique(),
        fileDocument,
      )
      .catch(async (error: unknown) => {
        await storage.deleteFile(appwriteConfig.bucketId, bucketFile.$id);
        handleError(error, "Failed to create file document");
      });

    safeRevalidate(path);
    return parseStringify(newFile);
  } catch (error) {
    handleError(error, "Failed to upload file");
  }
};

const createQueries = (
  currentUser: Models.Document,
  types: string[],
  searchText: string,
  sort: string,
  limit?: number,
  offset?: number,
) => {
  const queries = [
    Query.or([
      Query.equal("owner", [currentUser.$id]),
      Query.contains("users", [currentUser.email]),
    ]),
  ];

  if (types.length > 0) queries.push(Query.equal("type", types));
  if (searchText) queries.push(Query.contains("name", searchText));
  if (typeof offset === "number" && offset >= 0) queries.push(Query.offset(offset));
  if (typeof limit === "number" && limit > 0) {
    queries.push(Query.limit(Math.min(limit, 100)));
  }

  if (sort) {
    const [sortBy, orderBy] = sort.split("-");
    if (ALLOWED_SORT_FIELDS.has(sortBy)) {
      queries.push(
        orderBy === "asc" ? Query.orderAsc(sortBy) : Query.orderDesc(sortBy),
      );
    }
  }

  return queries;
};

export const getFiles = async ({
  types = [],
  searchText = "",
  sort = "$createdAt-desc",
  limit,
  offset,
}: GetFilesProps) => {
  const { databases } = await createAdminClient();

  try {
    const currentUser = await getCurrentUser();

    if (!currentUser) throw new Error("User not found");

    const queries = createQueries(
      currentUser,
      types,
      searchText,
      sort,
      limit,
      offset,
    );

    const files = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      queries,
    );

    return parseStringify(files);
  } catch (error) {
    handleError(error, "Failed to get files");
  }
};

export const renameFile = async ({
  fileId,
  name,
  path,
}: RenameFileProps) => {
  const { databases } = await createAdminClient();

  try {
    const currentUser = await assertAuthenticatedUser();
    const existingFile = await assertFileOwnership(
      databases,
      fileId,
      currentUser.$id,
    );

    const safeBaseName = sanitizeFileName(name);
    const newName = existingFile.extension
      ? `${safeBaseName}.${existingFile.extension}`
      : safeBaseName;

    const updatedFile = await databases.updateDocument(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      fileId,
      {
        name: newName,
      },
    );

    safeRevalidate(path);
    return parseStringify(updatedFile);
  } catch (error) {
    handleError(error, "Failed to rename file");
  }
};

const emailsSchema = z.array(z.string().trim().email()).max(50);

export const updateFileUsers = async ({
  fileId,
  emails,
  path,
}: UpdateFileUsersProps) => {
  const { databases } = await createAdminClient();
  try {
    const currentUser = await assertAuthenticatedUser();
    await assertFileOwnership(databases, fileId, currentUser.$id);

    const parsedEmails = emailsSchema.safeParse(emails);
    if (!parsedEmails.success) {
      throw new Error("Invalid email list");
    }

    const uniqueEmails = Array.from(new Set(parsedEmails.data));
    const users = uniqueEmails.length
      ? await databases.listDocuments(
          appwriteConfig.databaseId,
          appwriteConfig.usersCollectionId,
          [Query.equal("email", uniqueEmails)],
        )
      : { documents: [] };
    const registeredEmails = new Set(
      users.documents.map((user) => user.email as string),
    );
    const hasUnregistered = uniqueEmails.some(
      (email) => !registeredEmails.has(email),
    );

    if (hasUnregistered) {
      throw new Error("One or more email addresses are not registered.");
    }

    const updatedFile = await databases.updateDocument(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      fileId,
      {
        users: uniqueEmails,
      },
    );
    safeRevalidate(path);
    return parseStringify(updatedFile);
  } catch (error) {
    handleError(error, "Failed to update file sharing");
  }
};

export const getTotalDocumentCount = async () => {
  try {
    const { databases } = await createSessionClient();
    const currentUser = await getCurrentUser();
    if (!currentUser) throw new Error("User is not authenticated.");
    const data = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      [
        Query.equal("owner", [currentUser.$id]),
        Query.limit(1),
        Query.offset(0),
      ],
    );
    return parseStringify(data.total);
  } catch (error) {
    handleError(error, "Error calculating total document used: ");
  }
};

export const deleteFile = async ({
  fileId,
  path,
}: DeleteFileProps) => {
  const { databases, storage } = await createAdminClient();

  try {
    const currentUser = await assertAuthenticatedUser();
    const existingFile = await assertFileOwnership(
      databases,
      fileId,
      currentUser.$id,
    );

    const deletedFile = await databases.deleteDocument(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      fileId,
    );

    if (deletedFile && existingFile.bucketId) {
      await storage.deleteFile(appwriteConfig.bucketId, existingFile.bucketId);
    }

    safeRevalidate(path);
    return parseStringify({ status: "success" });
  } catch (error) {
    handleError(error, "Failed to delete file");
  }
};

// ============================== TOTAL FILE SPACE USED
export async function getTotalSpaceUsed() {
  try {
    const { databases } = await createSessionClient();
    const currentUser = await getCurrentUser();
    if (!currentUser) throw new Error("User is not authenticated.");
    const total = await getTotalDocumentCount();
    const files = await databases.listDocuments(
      appwriteConfig.databaseId,
      appwriteConfig.filesCollectionId,
      [
        Query.equal("owner", [currentUser.$id]),
        Query.limit(total),
        Query.offset(0),
      ],
    );
    if (!files || !Array.isArray(files.documents)) {
      throw new Error("Failed to fetch files or documents is not iterable.");
    }
    const totalSpace = {
      image: { size: 0, latestDate: "" },
      document: { size: 0, latestDate: "" },
      video: { size: 0, latestDate: "" },
      audio: { size: 0, latestDate: "" },
      other: { size: 0, latestDate: "" },
      used: 0,
      all: 2 * 1024 * 1024 * 1024, // 2GB available bucket storage
    };

    for (const file of files.documents) {
      const fileType = file.type as FileType;

      // Skip files with no recognized type
      if (!fileType || !totalSpace[fileType]) {
        totalSpace.other.size += file.size || 0;
        continue;
      }

      // Add file size to the correct category
      totalSpace[fileType].size += file.size || 0;
      totalSpace.used += file.size || 0;

      // Update the latest date if necessary
      if (
        !totalSpace[fileType].latestDate ||
        new Date(file.$updatedAt) > new Date(totalSpace[fileType].latestDate)
      ) {
        totalSpace[fileType].latestDate = file.$updatedAt;
      }
    }

    return parseStringify(totalSpace);
  } catch (error) {
    handleError(error, "Error calculating total space used: ");
  }
}
