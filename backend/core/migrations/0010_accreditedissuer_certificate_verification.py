from django.db import migrations, models
from django.utils import timezone


class Migration(migrations.Migration):

    dependencies = [
        ('core', '0009_applicantdocument_scan_dpi_legibility_warning'),
    ]

    operations = [
        migrations.CreateModel(
            name='AccreditedIssuer',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('issuer_name', models.CharField(max_length=255, unique=True)),
                ('aliases', models.JSONField(blank=True, default=list)),
                ('is_active', models.BooleanField(default=True)),
                ('created_at', models.DateTimeField(default=timezone.now)),
                ('updated_at', models.DateTimeField(auto_now=True)),
            ],
            options={
                'db_table': 'accredited_issuers',
                'ordering': ['issuer_name'],
            },
        ),
        migrations.AddField(
            model_name='applicantdocument',
            name='certificate_verification_status',
            field=models.CharField(blank=True, choices=[('', 'Not Checked'), ('verified', 'Verified'), ('unaccredited', 'Unaccredited'), ('incomplete', 'Incomplete')], default='', max_length=20),
        ),
        migrations.AddField(
            model_name='applicantdocument',
            name='certificate_issuer_accredited',
            field=models.BooleanField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='applicantdocument',
            name='certificate_verified_issuer',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
        migrations.AddField(
            model_name='applicantdocument',
            name='certificate_verification_message',
            field=models.TextField(blank=True, default=''),
        ),
    ]