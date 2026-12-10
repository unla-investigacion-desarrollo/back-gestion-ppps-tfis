import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto';
import { Role, User } from './entities/user.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Student } from './entities/student.entity';
import { Professor } from './entities/professor.entity';
import { CreateStudentDto } from './dto/create-student.dto';
import * as bcrypt from 'bcrypt';
import { CreateProfessorDto } from './dto/create-professor.dto';
import { RegisterProfessorDto } from './dto/register-professor.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { JwtPayload } from 'src/auth/types/jwt-payload.interface';
import { MailService } from 'src/mail/mail.service';
import { ChangePasswordDto } from 'src/auth/dto/change-password.dto';
import { Ppp } from 'src/ppp/entities/ppp.entity';
import { StudentWork } from 'src/student-work/entities/student-work.entity';
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,

    @InjectRepository(Student)
    private studentsRepository: Repository<Student>,

    @InjectRepository(Professor)
    private professorsRepository: Repository<Professor>,

    @InjectRepository(Ppp)
    private pppRepository: Repository<Ppp>,

    @InjectRepository(StudentWork)
    private studentWorkRepository: Repository<StudentWork>,

    private readonly mailService: MailService,

    private dataSource: DataSource,
  ) {}

  async onApplicationBootstrap() {
    const superAdminExists = await this.usersRepository.findOne({
      where: { role: Role.SUPERADMIN },
    });

    if (!superAdminExists) {
      const defaultEmail = process.env.SUPERADMIN_EMAIL;
      const defaultPassword = process.env.SUPERADMIN_PASSWORD;

      const hashedPassword = await bcrypt.hash(defaultPassword, 12);

      const rootUser = this.usersRepository.create({
        firstName: 'Sistemas',
        lastName: 'UNLa',
        email: defaultEmail,
        dni: '00000000',
        password: hashedPassword,
        role: Role.SUPERADMIN,
        isActive: true,
      });

      await this.usersRepository.save(rootUser);
      console.log('Superadmin por defecto creado con éxito.');
    }
  }

  async createUserAdmin(createUserDto: CreateUserDto) {
    return this.dataSource.transaction(async (manager) => {
      const userRepo = manager.getRepository(User);

      const { password, ...rest } = createUserDto;

      const hashed = await bcrypt.hash(password, 12);
      const userAdmin = userRepo.create({
        ...rest,
        password: hashed,
        role: Role.ADMIN,
      });
      await userRepo.save(userAdmin);

      return userAdmin;
    });
  }

  async createUserAndStudent(
    createUserDto: CreateUserDto,
    createStudentDto: CreateStudentDto,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const studentRepo = manager.getRepository(Student);

      const { password, ...rest } = createUserDto;

      const hashed = await bcrypt.hash(password, 12);
      const user = userRepo.create({ ...rest, password: hashed });
      await userRepo.save(user);

      const student = studentRepo.create({ user, ...createStudentDto });
      await studentRepo.save(student);

      return student;
    });
  }

  // Referencia: https://bluuweb.dev/nestjs/auth-jwt.html
  async findOneByEmail(email: string) {
    return await this.usersRepository.findOne({
      where: { email },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        password: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
      },
    });
  }

  async findOneByDNI(dni: string) {
    return await this.usersRepository.findOneBy({ dni });
  }

  async findAll() {
    return await this.usersRepository.find();
  }

  async findOne(id: number) {
    const user = await this.usersRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    return user;
  }

  async getProfile(userId: number, requester: JwtPayload) {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (
      requester.id !== user.id &&
      requester.role !== Role.ADMIN &&
      requester.role !== Role.SUPERADMIN
    ) {
      throw new ForbiddenException('No tienes permiso para ver este perfil');
    }

    const baseUser = {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      dni: user.dni,
      email: user.email,
      role: user.role,
    };

    if (user.role === Role.STUDENT) {
      const student = await this.studentsRepository.findOne({
        where: { id_user: user.id },
      });

      if (!student) {
        return baseUser;
      }

      return {
        ...baseUser,
        yearOfAdmission: student.yearOfAdmission,
        completedCoursesWithFinal: student.completedCoursesWithFinal,
        completedCoursesWithoutFinal: student.completedCoursesWithoutFinal,
      };
    }

    if (user.role === Role.PROFESSOR) {
      const professor = await this.professorsRepository.findOne({
        where: { id_user: user.id },
      });

      if (!professor) {
        return baseUser;
      }

      return {
        ...baseUser,
        specialization: professor.specialization,
        isTutor: professor.isTutor,
      };
    }

    return baseUser;
  }

  async remove(id: number, requester: JwtPayload) {
    if (id === requester.id) {
      throw new BadRequestException('No puedes eliminar tu propia cuenta');
    }

    const user = await this.usersRepository.findOne({ where: { id } });
    if (!user) throw new NotFoundException('Usuario no encontrado');

    if (
      (user.role === Role.ADMIN || user.role === Role.SUPERADMIN) &&
      requester.role !== Role.SUPERADMIN
    ) {
      throw new ForbiddenException(
        'No está permitido eliminar a un Administrador o SuperAdmin. Se requiere rol Superadmin',
      );
    }

    if (user.role === Role.STUDENT) {
      const student = await this.studentsRepository.findOne({
        where: { id_user: id },
        relations: ['activeProjects'],
      });
      if (
        student &&
        student.activeProjects &&
        student.activeProjects.length > 0
      ) {
        throw new BadRequestException(
          'El estudiante participa en un Proyecto (TFI). Debe desactivar su cuenta.',
        );
      }

      const pppCount = await this.pppRepository.count({
        where: { student: { id_user: id } },
      });
      if (pppCount > 0) {
        throw new BadRequestException(
          'El estudiante tiene registros en Prácticas Pre-Profesionales (PPP). Debe desactivar su cuenta.',
        );
      }
    } else if (user.role === Role.PROFESSOR) {
      const professor = await this.professorsRepository.findOne({
        where: { id_user: id },
        relations: ['activeProjects'],
      });
      if (
        professor &&
        professor.activeProjects &&
        professor.activeProjects.length > 0
      ) {
        throw new BadRequestException(
          'El docente está asignado como tutor en un Proyecto. Debe desactivar su cuenta.',
        );
      }

      const evaluationsCount = await this.studentWorkRepository.count({
        where: [
          { lastReviewedBy: { id_user: id } },
          { lastTutoredBy: { id_user: id } },
        ],
      });
      if (evaluationsCount > 0) {
        throw new BadRequestException(
          'El docente ha participado como evaluador calificando proyectos. Debe desactivar su cuenta.',
        );
      }
    }

    if (user.role === Role.STUDENT) {
      await this.studentsRepository.delete({ id_user: id });
    } else if (user.role === Role.PROFESSOR) {
      await this.professorsRepository.delete({ id_user: id });
    }

    await this.usersRepository.delete(id);

    return {
      message:
        'Usuario eliminado permanentemente del sistema (no poseía historial).',
    };
  }

  async createProfessor(
    createUserDto: CreateUserDto,
    createProfessorDto: CreateProfessorDto,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const professorRepo = manager.getRepository(Professor);

      const { password, ...rest } = createUserDto;
      const hashed = await bcrypt.hash(password, 12);

      const user = userRepo.create({
        ...rest,
        password: hashed,
        role: Role.PROFESSOR,
      });
      await userRepo.save(user);

      const professor = professorRepo.create({
        user,
        specialization: createProfessorDto.specialization,
        isTutor: createProfessorDto.isTutor,
      });
      await professorRepo.save(professor);

      return professor;
    });
  }

  async registerProfessor(registerProfessorDto: RegisterProfessorDto) {
    const userExistsByDNI = await this.findOneByDNI(registerProfessorDto.dni);
    if (userExistsByDNI) {
      throw new ConflictException('Ya existe un usuario con ese DNI');
    }

    const userExistsByEmail = await this.findOneByEmail(
      registerProfessorDto.email,
    );
    if (userExistsByEmail) {
      throw new ConflictException('Ya existe un usuario con ese email');
    }

    const createUserDto: CreateUserDto = {
      firstName: registerProfessorDto.firstName,
      lastName: registerProfessorDto.lastName,
      dni: registerProfessorDto.dni,
      email: registerProfessorDto.email,
      password: registerProfessorDto.password,
      fileNumber: registerProfessorDto.fileNumber,
    };

    const createProfessorDto: CreateProfessorDto = {
      specialization: registerProfessorDto.specialization,
      isTutor: registerProfessorDto.isTutor,
    };

    const professor = await this.createProfessor(
      createUserDto,
      createProfessorDto,
    );

    await this.mailService.sendWelcomeEmail(
      registerProfessorDto.email,
      registerProfessorDto.firstName,
    );

    return {
      message: 'Profesor creado exitosamente',
      professorId: professor.id_user,
    };
  }

  async registerAdmin(createUserDto: CreateUserDto) {
    const userExistsByDNI = await this.findOneByDNI(createUserDto.dni);
    if (userExistsByDNI) {
      throw new ConflictException('Ya existe un usuario con ese DNI');
    }

    const userExistsByEmail = await this.findOneByEmail(createUserDto.email);
    if (userExistsByEmail) {
      throw new ConflictException('Ya existe un usuario con ese email');
    }

    const admin = await this.createUserAdmin(createUserDto);

    await this.mailService.sendWelcomeEmail(
      createUserDto.email,
      createUserDto.firstName,
    );

    return {
      message: 'Admin creado exitosamente',
      adminId: admin.id,
      adminEmail: admin.email,
    };
  }

  async updateProfile(
    userId: number,
    updateUserDto: UpdateUserDto,
    reqUser: JwtPayload,
  ) {
    const userToUpdate = await this.usersRepository.findOne({
      where: { id: userId },
    });

    if (!userToUpdate) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (
      reqUser.id !== userToUpdate.id &&
      reqUser.role !== Role.ADMIN &&
      reqUser.role !== Role.SUPERADMIN
    ) {
      throw new ForbiddenException(
        'No tienes permiso para actualizar este perfil',
      );
    }

    if (
      userToUpdate.role === Role.SUPERADMIN &&
      reqUser.role !== Role.SUPERADMIN
    ) {
      throw new ForbiddenException(
        'Un Administrador no puede modificar a un SuperAdmin',
      );
    }

    await this.usersRepository.update(userId, {
      firstName: updateUserDto.firstName,
      lastName: updateUserDto.lastName,
      dni: updateUserDto.dni,
      email: updateUserDto.email,
      fileNumber: updateUserDto.fileNumber,
    });

    if (userToUpdate.role === Role.STUDENT) {
      await this.studentsRepository.update(
        { id_user: userToUpdate.id },
        {
          yearOfAdmission: updateUserDto.yearOfAdmission,
          completedCoursesWithFinal: updateUserDto.completedCoursesWithFinal,
          completedCoursesWithoutFinal:
            updateUserDto.completedCoursesWithoutFinal,
        },
      );
    } else if (userToUpdate.role === Role.PROFESSOR) {
      await this.professorsRepository.update(
        { id_user: userToUpdate.id },
        {
          specialization: updateUserDto.specialization,
          isTutor: updateUserDto.isTutor,
        },
      );
    }

    return { message: 'Perfil actualizado correctamente' };
  }

  async updateStatus(id: number, isActive: boolean, requester: JwtPayload) {
    if (id === requester.id && !isActive) {
      throw new BadRequestException(
        'No puedes desactivar tu propia cuenta de administrador',
      );
    }
    const user = await this.usersRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (user.role === Role.ADMIN && requester.role !== Role.SUPERADMIN) {
      throw new ForbiddenException(
        'No está permitido cambiar el estado de otro usuario con rol Administrador. Se requiere rol Superadmin.',
      );
    }

    user.isActive = isActive;
    await this.usersRepository.save(user);

    const accion = user.isActive ? 'activado' : 'desactivado';

    return {
      message: 'Usuario ' + accion + ' con éxito',
      user: {
        id: user.id,
        email: user.email,
        isActive: user.isActive,
      },
    };
  }

  async updatePassword(id: number, newHashedPassword: string) {
    const user = await this.usersRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    user.password = newHashedPassword;
    await this.usersRepository.save(user);

    return { message: 'Contraseña actualizada con éxito' };
  }

  async changePassword(
    userId: number,
    changePasswordDto: ChangePasswordDto,
    requesterId: number,
  ) {
    if (userId !== requesterId) {
      throw new ForbiddenException(
        'No tienes permiso para modificar la contraseña de otro usuario',
      );
    }

    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: {
        id: true,
        password: true,
        mustChangePassword: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    const isPasswordValid = await bcrypt.compare(
      changePasswordDto.currentPassword,
      user.password,
    );

    if (!isPasswordValid) {
      throw new BadRequestException('La contraseña actual es incorrecta');
    }

    const hashedNewPassword = await bcrypt.hash(
      changePasswordDto.newPassword,
      12,
    );

    user.password = hashedNewPassword;
    user.mustChangePassword = false;
    await this.usersRepository.save(user);

    return { message: 'Contraseña actualizada con éxito' };
  }

  async resetPasswordToDefault(id: number, requester: JwtPayload) {
    if (id === requester.id) {
      throw new BadRequestException(
        'No puedes restablecer tu propia contraseña desde esta opción',
      );
    }

    const user = await this.usersRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (user.role === Role.SUPERADMIN) {
      throw new ForbiddenException(
        'No está permitido restablecer la contraseña de un SuperAdmin',
      );
    }

    if (user.role === Role.ADMIN && requester.role !== Role.SUPERADMIN) {
      throw new ForbiddenException(
        'No tienes permiso para restablecer la contraseña de un Administrador',
      );
    }

    const defaultPassword = process.env.DEFAULT_RESET_PASSWORD;
    const hashedPassword = await bcrypt.hash(defaultPassword, 12);

    user.password = hashedPassword;
    user.mustChangePassword = true;
    await this.usersRepository.save(user);

    const timestamp = new Date().toISOString();
    this.logger.log(
      `[PASSWORD_RESET] Admin ID=${requester.id} (${requester.email}, rol=${requester.role}) restableció la contraseña de User ID=${user.id} (${user.email}) el ${timestamp}`,
    );

    return {
      message: 'Contraseña restablecida a la clave por defecto con éxito',
      defaultPassword: defaultPassword,
    };
  }
}
