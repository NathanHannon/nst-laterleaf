import {
    Column,
    CreateDateColumn,
    Entity,
    PrimaryGeneratedColumn,
} from 'typeorm';

@Entity({ name: 'user_extension_tokens' })
export class ExtensionAuthToken {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column({ name: 'user_id', type: 'uuid' })
    userId: string;

    @Column({ name: 'code_hash', type: 'text', nullable: true })
    codeHash?: string | null;

    @Column({ name: 'code_expires_at', type: 'timestamp', nullable: true })
    codeExpiresAt?: Date | null;

    @Column({ name: 'token_hash', type: 'text', nullable: true })
    tokenHash?: string | null;

    @Column({ name: 'label', type: 'text', nullable: true, default: 'Browser Extension' })
    label?: string | null;

    @Column({ name: 'last_used_at', type: 'timestamp', nullable: true })
    lastUsedAt?: Date | null;

    @Column({ name: 'revoked_at', type: 'timestamp', nullable: true })
    revokedAt?: Date | null;

    @CreateDateColumn({ name: 'created_at' })
    createdAt: Date;
}
