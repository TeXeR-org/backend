import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { AuditModule } from '../audit/audit.module';
import { ProjectsModule } from '../projects/projects.module';
import { SettingsModule } from '../settings/settings.module';
import { McpOAuthProvider } from './oauth.provider';
import { McpToolsService } from './mcp-tools.service';
import { OAuthController } from './oauth.controller';

/** TeXeR for AI tools: the MCP server at <mcp>/mcp and the OAuth server it signs people in with (mounted in mount.ts), and the consent and connected-apps endpoints (OAuthController). */
@Module({
  imports: [
    PrismaModule,
    ApiKeysModule,
    AuditModule,
    ProjectsModule,
    SettingsModule,
  ],
  controllers: [OAuthController],
  providers: [McpOAuthProvider, McpToolsService],
  exports: [McpOAuthProvider, McpToolsService],
})
export class McpModule {}
