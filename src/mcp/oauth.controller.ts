import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
} from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { McpOAuthProvider } from './oauth.provider';

class DecisionDto {
  @IsBoolean()
  approve!: boolean;
}

/**
 * The person's side of connecting an AI tool: the consent page on texer.org reads a pending request and answers it, and Settings lists the connected apps and disconnects them. Signed in only (an API key cannot approve or revoke: /oauth is session-only in JwtAuthGuard).
 */
@Controller('oauth')
export class OAuthController {
  constructor(private readonly provider: McpOAuthProvider) {}

  @Get('requests/:id')
  async request(@Param('id') id: string) {
    const pending = await this.provider.pendingRequest(id);
    if (!pending)
      throw new HttpException(
        'This request has expired or was already answered. Start connecting again from the app.',
        HttpStatus.NOT_FOUND,
      );
    return pending;
  }

  @Post('requests/:id')
  async decide(
    @CurrentUser() userId: number,
    @Param('id') id: string,
    @Body() body: DecisionDto,
  ) {
    const redirectTo = await this.provider.decide(id, userId, body.approve);
    if (!redirectTo)
      throw new HttpException(
        'This request has expired or was already answered. Start connecting again from the app.',
        HttpStatus.NOT_FOUND,
      );
    return { redirectTo };
  }

  @Get('grants')
  grants(@CurrentUser() userId: number) {
    return this.provider.grantsFor(userId);
  }

  @Delete('grants/:id')
  async revoke(
    @CurrentUser() userId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!(await this.provider.revokeGrant(userId, id)))
      throw new HttpException('No such connected app.', HttpStatus.NOT_FOUND);
    return { revoked: true };
  }
}
