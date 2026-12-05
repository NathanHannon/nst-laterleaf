import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'feature_flags' })
export class FeatureFlag {
    @PrimaryColumn({ type: 'varchar', length: 64 })
    key: string;

    @Column({ type: 'text' })
    value: string;

    @Column({ type: 'text', nullable: true })
    description?: string | null;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
