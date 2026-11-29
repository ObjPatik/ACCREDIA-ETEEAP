from rest_framework.permissions import BasePermission


class RolePermission(BasePermission):
    allowed_roles = ()

    def has_permission(self, request, view):
        return (
            request.user
            and request.user.is_authenticated
            and request.user.role in self.allowed_roles
        )


class IsApplicant(RolePermission):
    allowed_roles = ('applicant',)


class IsEvaluator(RolePermission):
    allowed_roles = ('evaluator',)


class IsAdmin(RolePermission):
    allowed_roles = ('admin',)


class IsEvaluatorOrAdmin(RolePermission):
    allowed_roles = ('evaluator', 'admin')
