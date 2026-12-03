from django.contrib import admin
from .models import AccreditedIssuer


@admin.register(AccreditedIssuer)
class AccreditedIssuerAdmin(admin.ModelAdmin):
	list_display = ('issuer_name', 'is_active', 'updated_at')
	list_filter = ('is_active',)
	search_fields = ('issuer_name',)
	ordering = ('issuer_name',)
