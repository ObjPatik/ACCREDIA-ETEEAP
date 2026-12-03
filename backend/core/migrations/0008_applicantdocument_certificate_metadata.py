from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('core', '0007_rubricassessment_rubricconfiguration'),
    ]

    operations = [
        migrations.AddField(
            model_name='applicantdocument',
            name='certificate_metadata',
            field=models.JSONField(blank=True, default=dict),
        ),
    ]