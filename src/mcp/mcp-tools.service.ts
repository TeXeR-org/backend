import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ProjectsService } from '../projects/projects.service';
import { ProjectsController } from '../projects/projects.controller';
import { HistoryService } from '../projects/history.service';
import { SettingsService } from '../settings/settings.service';
import { CollaborationGateway } from '../collaboration/collaboration.gateway';
import { siteUrls } from '../common/site';

/** Calls a person may make in a minute, all tools together, and compiles among them. */
const CALLS_PER_MINUTE = 120;
const COMPILES_PER_MINUTE = 10;
/** The longest text a tool returns in one piece, and the tail of a compile log it shows. */
const MAX_READ = 400_000;
const LOG_TAIL = 6_000;

const text = (value: string): CallToolResult => ({
  content: [{ type: 'text', text: value }],
});
const json = (value: unknown): CallToolResult =>
  text(JSON.stringify(value, null, 2));
const failure = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

/** A project as the projects list gives it: the fields the tool reports. */
type Listed = {
  uid: string;
  title: string;
  myRole: string;
  ownerName: string;
  archived?: boolean;
  invitationStatus?: string;
  updatedAt: Date;
  _count: { files: number };
};

/** What an HTTP error from the projects code says, as text. */
function httpMessage(err: HttpException): string {
  const body = err.getResponse();
  if (typeof body === 'string') return body;
  const message = (body as { message?: unknown }).message;
  return typeof message === 'string' ? message : err.message;
}

/** A project path as TeXeR stores it: relative, forward slashes, no `..`, no leading slash. */
function cleanPath(raw: string): string | null {
  const path = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '');
  if (
    !path ||
    path.length > 500 ||
    path.split('/').some((part) => part === '..' || part === '')
  )
    return null;
  return path;
}

/**
 * The tools an AI tool (Claude Code, claude.ai, Codex, Copilot, any MCP client) gets once a person connects it: their projects, as they can open them in TeXeR. Every tool checks the person's access to the project exactly as the editor does, writes go through the live document so whoever has the file open sees the change at once, and each write is kept as a version in the file's history, so an AI's edit can be looked at and undone like anyone's.
 */
@Injectable()
export class McpToolsService {
  private readonly logger = new Logger(McpToolsService.name);
  private readonly calls = new Map<number, number[]>();
  private readonly compiles = new Map<number, number[]>();

  constructor(
    private readonly projects: ProjectsService,
    private readonly history: HistoryService,
    private readonly settings: SettingsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Looked up when needed: the gateway's module depends on the projects module, as the projects controller notes. */
  private get live(): CollaborationGateway {
    return this.moduleRef.get(CollaborationGateway, { strict: false });
  }

  private get controller(): ProjectsController {
    return this.moduleRef.get(ProjectsController, { strict: false });
  }

  /** Sliding one-minute window per person. */
  private allow(
    store: Map<number, number[]>,
    userId: number,
    limit: number,
  ): boolean {
    const now = Date.now();
    const recent = (store.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) {
      store.set(userId, recent);
      return false;
    }
    recent.push(now);
    store.set(userId, recent);
    return true;
  }

  private async access(userId: number, project: string, edit = false) {
    const access = await this.projects.checkAccess(project, userId, {
      files: false,
    });
    if (!access.canView || !access.project)
      throw new Error(
        `No project "${project}" that you can open. list_projects shows yours.`,
      );
    if (edit && !access.canEdit)
      throw new Error('You can view this project but not edit it.');
    return access.project;
  }

  /** One server per request (the transport is stateless), bound to the person the token belongs to. */
  serverFor(userId: number): McpServer {
    const server = new McpServer(
      { name: 'texer', title: 'TeXeR', version: '1.0.0' },
      {
        instructions:
          "TeXeR is a LaTeX workspace. Each project is a set of files with one main document; projects are named by their uid (list_projects). Read a file before changing it, prefer edit_file for small changes, and compile after changes to check them: compile returns the errors with their file and line. Edits appear live for anyone who has the project open, and each one is kept in the file's history.",
      },
    );

    const tool = <T extends z.ZodRawShape>(
      name: string,
      description: string,
      input: T,
      annotations: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      },
      run: (args: z.infer<z.ZodObject<T>>) => Promise<CallToolResult>,
    ) => {
      server.registerTool(
        name,
        { description, inputSchema: input, annotations },
        (async (args: z.infer<z.ZodObject<T>>) => {
          if (!this.allow(this.calls, userId, CALLS_PER_MINUTE))
            return failure('Too many requests: wait a minute and try again.');
          try {
            return await run(args);
          } catch (err) {
            const message =
              err instanceof HttpException
                ? httpMessage(err)
                : (err as Error).message;
            return failure(message || 'Something went wrong.');
          }
        }) as never,
      );
    };

    const project = z.string().describe('The project uid, from list_projects.');
    const path = z
      .string()
      .describe(
        'The file path inside the project, such as main.tex or chapters/intro.tex.',
      );

    tool(
      'list_projects',
      'List the TeXeR projects you can open: your own and those shared with you, newest first.',
      {},
      { readOnlyHint: true },
      async () => {
        const list = (await this.projects.findByUserId(userId)) as Listed[];
        return json(
          list
            .filter((p) => !p.invitationStatus)
            .map((p) => ({
              uid: p.uid,
              title: p.title,
              role: p.myRole,
              owner: p.ownerName,
              archived: p.archived ?? false,
              files: p._count.files,
              updatedAt: p.updatedAt,
              url: `${siteUrls().frontend}/projects/${p.uid}`,
            })),
        );
      },
    );

    tool(
      'create_project',
      'Create a new, empty LaTeX project of yours (a main.tex to start from). Returns its uid.',
      { title: z.string().min(1).max(200) },
      {},
      async ({ title }) => {
        const created = await this.projects.create({
          userId,
          title: title.trim(),
        });
        return json({
          uid: created.uid,
          title: created.title,
          url: `${siteUrls().frontend}/projects/${created.uid}`,
        });
      },
    );

    tool(
      'list_files',
      "List a project's files and folders, with which one is the main document.",
      { project },
      { readOnlyHint: true },
      async ({ project: uid }) => {
        const p = await this.access(userId, uid);
        const files = await this.projects.getProjectFiles(p.id);
        const folders = await this.projectFolders(p.id);
        const settings = await this.settings.getProjectSettings(p.id);
        return json({
          main: settings.mainDocument,
          files: files
            .map((f) => ({
              path: f.path,
              kind: f.filePath ? 'binary' : 'text',
              characters: f.filePath ? undefined : (f.content?.length ?? 0),
            }))
            .sort((a, b) => a.path.localeCompare(b.path)),
          folders,
        });
      },
    );

    tool(
      'read_file',
      'Read a text file of a project as it is now (including what anyone is typing in it).',
      { project, path },
      { readOnlyHint: true },
      async ({ project: uid, path: raw }) => {
        const p = await this.access(userId, uid);
        const file = cleanPath(raw);
        if (!file) return failure('That is not a valid file path.');
        const stored = await this.projects.getFileByPath(p.id, file);
        if (!stored || stored.isFolder)
          return failure(
            `No file "${file}" in this project. list_files shows them.`,
          );
        if (stored.filePath)
          return failure(
            `"${file}" is a binary file (an image or a PDF); it has no text to read.`,
          );
        const content = this.live.liveText(uid, file) ?? stored.content ?? '';
        return text(
          content.length > MAX_READ
            ? `${content.slice(0, MAX_READ)}\n\n[… cut at ${MAX_READ} characters of ${content.length}]`
            : content,
        );
      },
    );

    tool(
      'write_file',
      'Write a text file: replaces its whole text, or creates it (and its folders) if it does not exist. Prefer edit_file for changes to part of a file.',
      { project, path, content: z.string().max(2_000_000) },
      { destructiveHint: true },
      async ({ project: uid, path: raw, content }) => {
        const p = await this.access(userId, uid, true);
        const file = cleanPath(raw);
        if (!file) return failure('That is not a valid file path.');
        const result = await this.write(userId, uid, p.id, file, content);
        return text(result);
      },
    );

    tool(
      'edit_file',
      'Replace one exact piece of a text file with new text. old_text must appear exactly once (include enough surrounding text to make it unique); read the file first.',
      { project, path, old_text: z.string().min(1), new_text: z.string() },
      { destructiveHint: true },
      async ({ project: uid, path: raw, old_text, new_text }) => {
        const p = await this.access(userId, uid, true);
        const file = cleanPath(raw);
        if (!file) return failure('That is not a valid file path.');
        const stored = await this.projects.getFileByPath(p.id, file);
        if (!stored || stored.isFolder || stored.filePath)
          return failure(`No text file "${file}" in this project.`);
        const current = this.live.liveText(uid, file) ?? stored.content ?? '';
        const at = current.indexOf(old_text);
        if (at < 0)
          return failure(
            'old_text was not found. Read the file again: it may have changed.',
          );
        if (current.indexOf(old_text, at + 1) >= 0)
          return failure(
            'old_text appears more than once. Include more of the surrounding text.',
          );
        return text(
          await this.write(
            userId,
            uid,
            p.id,
            file,
            current.slice(0, at) +
              new_text +
              current.slice(at + old_text.length),
          ),
        );
      },
    );

    tool(
      'delete_file',
      'Delete a file or a folder (with everything in it) from a project. The main document cannot be deleted.',
      { project, path },
      { destructiveHint: true },
      async ({ project: uid, path: raw }) => {
        const p = await this.access(userId, uid, true);
        const file = cleanPath(raw);
        if (!file) return failure('That is not a valid file path.');
        const stored = await this.projects.getFileByPath(p.id, file);
        if (!stored)
          return failure(`No file or folder "${file}" in this project.`);
        if (
          stored.isMain ||
          (await this.settings.getProjectSettings(p.id)).mainDocument === file
        )
          return failure('The main document cannot be deleted.');
        await this.projects.deleteFile(stored.id, p.id);
        await this.live.forgetPaths(uid, file);
        this.live.announce(uid, 'files-changed', {
          reason: 'tree',
          by: userId,
        });
        return text(`Deleted ${stored.isFolder ? 'folder' : 'file'} ${file}.`);
      },
    );

    tool(
      'compile',
      "Compile the project with TeX and report the result: whether a PDF was made, the errors and warnings with file and line, and the end of the log. The PDF opens in TeXeR at the project's address.",
      { project },
      { readOnlyHint: true },
      async ({ project: uid }) => {
        await this.access(userId, uid);
        if (!this.allow(this.compiles, userId, COMPILES_PER_MINUTE))
          return failure('Too many compiles: wait a minute and try again.');
        // What people are typing is written to the files first, so the compile reads the text as it is now.
        await this.live.flushFiles(uid);
        const result = (await this.controller.compile(userId, uid, {})) as {
          success?: boolean;
          errors?: unknown;
          warnings?: unknown;
          log?: unknown;
          duration?: unknown;
        };
        const log = typeof result.log === 'string' ? result.log : '';
        return json({
          success: !!result.success,
          errors: Array.isArray(result.errors) ? result.errors : [],
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          duration: result.duration ?? null,
          logTail: log.length > LOG_TAIL ? `…${log.slice(-LOG_TAIL)}` : log,
          url: `${siteUrls().frontend}/projects/${uid}`,
        });
      },
    );

    return server;
  }

  private async projectFolders(projectId: number) {
    const all = await this.projects.findFolders(projectId);
    return all.map((f) => f.path).sort();
  }

  /** Writes a file as the editor would: through the live document when it is open, to the stored file always, and as a version in its history. */
  private async write(
    userId: number,
    uid: string,
    projectId: number,
    file: string,
    content: string,
  ): Promise<string> {
    const stored = await this.projects.getFileByPath(projectId, file);
    if (stored?.isFolder) throw new Error(`"${file}" is a folder.`);
    if (stored?.filePath)
      throw new Error(
        `"${file}" is a binary file; it cannot be written as text.`,
      );
    if (!stored) {
      await this.projects.ensureFolders(projectId, file);
      await this.projects.createFile(projectId, { path: file, content });
      await this.live.forgetPaths(uid, file);
      this.live.announce(uid, 'files-changed', { reason: 'tree', by: userId });
    } else {
      await this.projects.writeFileContentByPath(uid, file, content);
      await this.live.replaceLiveText(uid, file, content);
    }
    await this.history
      .createSnapshot({
        projectId,
        projectUid: uid,
        filePath: file,
        content,
        savedById: userId,
        label: 'Changed by an AI tool',
      })
      .catch((err: Error) =>
        this.logger.warn(
          `No history version for ${uid}/${file}: ${err.message}`,
        ),
      );
    return `${stored ? 'Updated' : 'Created'} ${file} (${content.length} characters).`;
  }
}
