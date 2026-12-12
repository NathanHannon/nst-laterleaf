import { Global, Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UsersModule } from '../users/users.module';
import { WorkosStrategy } from './strategies/workos.strategy';
import { ExtensionAuthToken } from './entities/extension-auth-token.entity';
import { ExtensionAuthService } from './extension-auth.service';
import { ExtensionAuthController } from './extension-auth.controller';
import { AppAuthGuard } from './guards/auth.guard';

@Global()
@Module({
    imports: [
        PassportModule,
        TypeOrmModule.forFeature([ExtensionAuthToken]),
        UsersModule,
    ],
    controllers: [ExtensionAuthController],
    providers: [WorkosStrategy, ExtensionAuthService, AppAuthGuard],
    exports: [PassportModule, ExtensionAuthService, AppAuthGuard],
})
export class AuthModule { }
