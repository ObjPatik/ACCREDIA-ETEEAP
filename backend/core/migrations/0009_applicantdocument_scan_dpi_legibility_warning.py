from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('core', '0008_applicantdocument_certificate_metadata'),
    ]

    operations = [
        migrations.AddField(
            model_name='applicantdocument',
            name='scan_dpi',
            field=models.FloatField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='applicantdocument',
            name='legibility_warning',
            field=models.TextField(blank=True, default=''),
        ),
    ]